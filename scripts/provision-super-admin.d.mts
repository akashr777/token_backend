export interface CliArgs {
  phone: string
  confirm: boolean
  dryRun: boolean
}

export interface ProvisionInitialSuperAdminParams {
  supabaseUrl: string
  serviceRoleKey: string
  targetPhone: string
  confirmed?: boolean
  dryRun?: boolean
  adminClient?: unknown
}

export interface ProvisionInitialSuperAdminResult {
  status: 'promoted' | 'already_provisioned' | 'dry_run_ready'
  userId: string
  maskedPhone: string
  role?: 'super_admin'
  currentRole?: string
  targetRole?: 'super_admin'
  dryRun: boolean
}

export function parseCliArgs(argv: string[]): CliArgs
export function provisionInitialSuperAdmin(
  params: ProvisionInitialSuperAdminParams
): Promise<ProvisionInitialSuperAdminResult>
