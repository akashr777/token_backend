import { pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';

function normalizePhoneDigits(rawPhone, defaultCountryCode = '+91') {
  if (typeof rawPhone !== 'string') return null;
  const trimmed = rawPhone.trim();
  if (!trimmed) return null;

  let cleaned = trimmed.replace(/[\s\-().]/g, '');
  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`;
  }

  if (cleaned.startsWith('+')) {
    const digits = cleaned.slice(1).replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) return null;
    return { digits, e164: `+${digits}` };
  }

  const digitsOnly = cleaned.replace(/\D/g, '');
  if (digitsOnly.length === 10 && defaultCountryCode === '+91') {
    const full = `91${digitsOnly}`;
    return { digits: full, e164: `+${full}` };
  }

  if (digitsOnly.length >= 10 && digitsOnly.length <= 15) {
    return { digits: digitsOnly, e164: `+${digitsOnly}` };
  }

  return null;
}

function maskPhone(digits) {
  if (!digits || digits.length <= 4) return '****';
  return `***${digits.slice(-4)}`;
}

function assertServiceRoleCredential(serviceRoleKey) {
  if (typeof serviceRoleKey !== 'string' || !serviceRoleKey.trim()) {
    throw new Error(
      'Missing SUPABASE_SERVICE_ROLE_KEY. Refusing to run without trusted server-side admin credentials.'
    );
  }
  const trimmed = serviceRoleKey.trim().replace(/^["']|["']$/g, '');
  if (trimmed.includes('<') || trimmed.includes('>') || trimmed.includes('your-supabase-')) {
    throw new Error(
      'Invalid credential: replace the placeholder with your actual Supabase Secret key (sb_secret_...) or legacy service_role JWT.'
    );
  }
  if (trimmed.startsWith('sb_publishable_')) {
    throw new Error(
      'Invalid credential: publishable key cannot be used for Super Admin provisioning.'
    );
  }
  if (trimmed.startsWith('sbp_')) {
    throw new Error(
      'Invalid credential: sbp_ is a Supabase account access token, not the project Secret/service_role key. Copy the project Secret key (sb_secret_...) or legacy service_role JWT from Project Settings -> API Keys.'
    );
  }

  // Validate JWT role claim when a JWT-formatted key is provided.
  const parts = trimmed.split('.');
  if (parts.length === 3) {
    try {
      const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
      const payload = JSON.parse(payloadJson);
      if (payload?.role && payload.role !== 'service_role') {
        throw new Error(
          `Invalid JWT role "${String(payload.role)}". Expected service_role credential.`
        );
      }
      return;
    } catch (err) {
      if (err instanceof Error && err.message.includes('Invalid JWT role')) {
        throw err;
      }
      throw new Error(
        'Invalid JWT format in SUPABASE_SERVICE_ROLE_KEY. Copy the project Secret key (sb_secret_...) or legacy service_role JWT from Project Settings -> API Keys.'
      );
    }
  }

  if (!trimmed.startsWith('sb_secret_')) {
    throw new Error(
      'Unrecognized credential format. Expected a Supabase Secret key (sb_secret_...) or legacy service_role JWT from Project Settings -> API Keys.'
    );
  }
}

export function parseCliArgs(argv) {
  const args = {
    phone: '',
    confirm: false,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--confirm') {
      args.confirm = true;
    } else if (arg === '--dry-run') {
      args.dryRun = true;
    } else if (arg === '--phone' && argv[i + 1]) {
      args.phone = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--phone=')) {
      args.phone = arg.slice('--phone='.length);
    }
  }

  return args;
}

/**
 * One-time trusted server-side bootstrap that promotes an existing verified patient
 * account (`role = 'user'`) to initial `super_admin`.
 *
 * Security guarantees:
 * - Never exposes or logs service role keys.
 * - Never hardcodes target phone numbers.
 * - Verifies existing Auth user (phone + phone_confirmed_at) and matching profile row.
 * - Idempotent when the same account is already `super_admin`.
 * - Locks out promotion if another `super_admin` already exists (prevents unauthorized reuse).
 */
export async function provisionInitialSuperAdmin({
  supabaseUrl,
  serviceRoleKey,
  targetPhone,
  confirmed = false,
  dryRun = false,
  adminClient = null,
}) {
  if (!supabaseUrl || !supabaseUrl.trim()) {
    throw new Error('Missing SUPABASE_URL or NEXT_PUBLIC_SUPABASE_URL.');
  }

  assertServiceRoleCredential(serviceRoleKey);

  if (process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error(
      'NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY must never be set; service role keys cannot use NEXT_PUBLIC_.'
    );
  }

  const normalized = normalizePhoneDigits(targetPhone);
  if (!normalized) {
    throw new Error(
      'Missing or invalid SUPER_ADMIN_PHONE / --phone. Provide a valid E.164 mobile number (e.g. +91XXXXXXXXXX).'
    );
  }

  if (!dryRun && !confirmed) {
    throw new Error(
      'Confirmation required: pass --confirm or set CONFIRM_SUPER_ADMIN_PROMOTION=YES (or use --dry-run to inspect).'
    );
  }

  const supabase =
    adminClient ??
    createClient(supabaseUrl.trim(), serviceRoleKey.trim(), {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });

  // 1. Locate existing verified Auth user matching normalized phone digits.
  let matchedUser = null;
  let page = 1;
  const perPage = 200;

  while (true) {
    const { data, error } = await supabase.auth.admin.listUsers({
      page,
      perPage,
    });
    if (error) {
      throw new Error(`Failed to query auth users: ${error.message}`);
    }

    const users = data?.users ?? [];
    for (const user of users) {
      const userDigits = String(user.phone ?? '').replace(/\D/g, '');
      if (userDigits && userDigits === normalized.digits) {
        matchedUser = user;
        break;
      }
    }

    if (matchedUser || users.length < perPage) {
      break;
    }
    page += 1;
  }

  if (!matchedUser) {
    throw new Error(
      `No existing Auth user found for phone ${maskPhone(normalized.digits)}. Sign in once with OTP before provisioning.`
    );
  }

  if (!matchedUser.phone_confirmed_at) {
    throw new Error(
      `Target Auth user ${matchedUser.id} has not completed mobile OTP verification.`
    );
  }

  // 2. Verify corresponding public.profiles row exists.
  const { data: targetProfile, error: targetProfileError } = await supabase
    .from('profiles')
    .select('id, full_name, mobile_number, role')
    .eq('id', matchedUser.id)
    .single();

  if (targetProfileError || !targetProfile) {
    throw new Error(
      `No public.profiles row found for Auth user ${matchedUser.id}.`
    );
  }

  // 3. Enforce single-bootstrap / prevent unauthorized reuse.
  const { data: existingAdmins, error: adminsError } = await supabase
    .from('profiles')
    .select('id')
    .eq('role', 'super_admin');

  if (adminsError) {
    throw new Error(`Failed to verify existing Super Admins: ${adminsError.message}`);
  }

  const existingList = existingAdmins ?? [];
  const otherAdmins = existingList.filter((row) => row.id !== matchedUser.id);
  if (otherAdmins.length > 0) {
    throw new Error(
      'One-time initial Super Admin bootstrap is locked: another super_admin account already exists.'
    );
  }

  // 4. Idempotent return if this exact verified account is already super_admin.
  if (targetProfile.role === 'super_admin') {
    if (!dryRun && matchedUser.app_metadata?.role !== 'super_admin') {
      const { error: metaError } = await supabase.auth.admin.updateUserById(
        matchedUser.id,
        {
          app_metadata: {
            ...(matchedUser.app_metadata ?? {}),
            role: 'super_admin',
          },
        }
      );
      if (metaError) {
        throw new Error(`Failed to sync Auth app_metadata: ${metaError.message}`);
      }
    }

    return {
      status: 'already_provisioned',
      userId: matchedUser.id,
      maskedPhone: maskPhone(normalized.digits),
      role: 'super_admin',
      dryRun,
    };
  }

  if (targetProfile.role !== 'user') {
    throw new Error(
      `Target profile role is "${targetProfile.role}". Only an existing patient account (role="user") can be promoted to initial super_admin.`
    );
  }

  if (dryRun) {
    return {
      status: 'dry_run_ready',
      userId: matchedUser.id,
      maskedPhone: maskPhone(normalized.digits),
      currentRole: targetProfile.role,
      targetRole: 'super_admin',
      dryRun: true,
    };
  }

  // 5. Promote inside Auth app_metadata and public.profiles (service_role permitted by trg_protect_profile_role).
  const { error: updateMetaError } = await supabase.auth.admin.updateUserById(
    matchedUser.id,
    {
      app_metadata: {
        ...(matchedUser.app_metadata ?? {}),
        role: 'super_admin',
      },
    }
  );

  if (updateMetaError) {
    throw new Error(`Failed to update Auth app_metadata: ${updateMetaError.message}`);
  }

  const { data: updatedProfile, error: updateProfileError } = await supabase
    .from('profiles')
    .update({ role: 'super_admin' })
    .eq('id', matchedUser.id)
    .eq('role', 'user')
    .select('id, role')
    .single();

  if (updateProfileError || !updatedProfile || updatedProfile.role !== 'super_admin') {
    throw new Error(
      `Failed to promote profile to super_admin: ${updateProfileError?.message ?? 'unknown error'}`
    );
  }

  return {
    status: 'promoted',
    userId: matchedUser.id,
    maskedPhone: maskPhone(normalized.digits),
    role: updatedProfile.role,
    dryRun: false,
  };
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  const result = await provisionInitialSuperAdmin({
    supabaseUrl:
      process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? '',
    serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
    targetPhone: cli.phone || process.env.SUPER_ADMIN_PHONE || '',
    confirmed:
      cli.confirm ||
      process.env.CONFIRM_SUPER_ADMIN_PROMOTION?.trim().toUpperCase() === 'YES',
    dryRun: cli.dryRun,
  });

  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
