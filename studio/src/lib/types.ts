// ---------------------------------------------------------------------------
// Shared types for the LiteBase Studio project management system
// ---------------------------------------------------------------------------

export type ProjectStatus = "creating" | "active" | "paused" | "deleting" | "error";

export interface Project {
  readonly id: string;
  readonly name: string;
  readonly display_name: string;
  readonly database_name: string;
  readonly jwt_secret: string;
  readonly anon_key: string;
  readonly service_role_key: string;
  readonly gotrue_container_id: string | null;
  readonly postgrest_container_id: string | null;
  /** Null for adopted projects, which publish no ports. */
  readonly gotrue_port: number | null;
  readonly postgrest_port: number | null;
  readonly gotrue_url: string | null;
  readonly postgrest_url: string | null;
  readonly status: ProjectStatus;
  readonly created_at: string;
  readonly updated_at: string;
  /** NULL for older projects, which still use the shared database account. */
  readonly db_owner_password: string | null;
  readonly db_auth_password: string | null;
  readonly db_rest_password: string | null;
  readonly db_storage_password: string | null;
  /** The one address apps use as their Supabase URL. Null without a gateway. */
  readonly public_url: string | null;
  readonly gateway_port: number | null;
  readonly gateway_container_id: string | null;
  readonly storage_container_id: string | null;
  /**
   * "adopted": LiteBase shows, queries and backs up this project, but something
   * else created its containers and keeps managing them. Its container columns
   * hold names, so they stay correct when the containers are upgraded.
   */
  readonly management: "litebase" | "adopted";
  readonly db_container_id: string | null;
  readonly db_host: string | null;
  readonly db_admin_user: string | null;
  readonly db_admin_password: string | null;
  /** Owns the app's tables. The SQL editor acts as this role. */
  readonly db_owner_role: string | null;
  readonly db_system_id: string | null;
}

export type ServiceStatus = "running" | "stopped" | "not_found";

/** The only project fields the API returns. See lib/project-view.ts. */
export type PublicProject = Pick<
  Project,
  | "id" | "name" | "display_name" | "database_name" | "gotrue_port" | "postgrest_port"
  | "gotrue_url" | "postgrest_url" | "public_url" | "gateway_port" | "management"
  | "status" | "created_at" | "updated_at"
>;

/** Returned once, to the administrator who created the project. */
export interface CreatedProject extends PublicProject {
  readonly anon_key: string;
  readonly service_role_key: string;
  readonly database_url: string;
}

export interface ProjectWithStats extends PublicProject {
  readonly table_count: number;
  readonly user_count: number;
  readonly db_size: string;
  readonly gotrue_status: ServiceStatus;
  readonly postgrest_status: ServiceStatus;
  /** Null when the project does not have this service. */
  readonly storage_status: ServiceStatus | null;
  readonly gateway_status: ServiceStatus | null;
}

export interface CreateProjectRequest {
  readonly name: string;
  readonly displayName: string;
  readonly gotrueUrl?: string;
  readonly postgrestUrl?: string;
  readonly siteUrl?: string;
  /** Adds a gateway: one address for sign-in, data and files. */
  readonly gateway?: boolean;
  /** The gateway's public https address. */
  readonly publicUrl?: string;
  /** Adds file storage, and the gateway it needs. */
  readonly storage?: boolean;
}

/** Adds services to an existing project. */
export type AddServicesRequest = Pick<CreateProjectRequest, "gateway" | "publicUrl" | "storage">;

export interface AdoptProjectRequest {
  readonly name: string;
  readonly displayName: string;
  /** Names of containers that are already running. */
  readonly containers: {
    readonly database: string;
    readonly auth: string;
    readonly rest: string;
    readonly storage?: string;
    readonly gateway?: string;
  };
  /** Only needed without a storage container, which has both keys. */
  readonly anonKey?: string;
  readonly serviceRoleKey?: string;
  /** True: check everything that can be checked without changing anything. */
  readonly dryRun?: boolean;
}

/** What was found. Contains no secrets. */
export interface AdoptionReport {
  readonly name: string;
  readonly public_url: string | null;
  readonly database_name: string;
  readonly containers: readonly { readonly service: string; readonly name: string; readonly image: string }[];
  /** Only after adopting: the dry run does not connect to the database. */
  readonly project_id?: string;
  readonly postgres_version?: string;
  readonly tables?: number;
  readonly users?: number;
}

export interface UpdateProjectRequest {
  readonly display_name?: string;
}

export interface ApiResponse<T = unknown> {
  readonly success: boolean;
  readonly data?: T;
  readonly error?: string;
}

// ---------------------------------------------------------------------------
// Table Editor types
// ---------------------------------------------------------------------------

export interface TableInfo {
  readonly name: string;
  readonly schema: string;
  readonly row_count_estimate: number;
  readonly size_bytes: number;
  readonly size_pretty: string;
}

export interface ColumnInfo {
  readonly name: string;
  readonly type: string;
  readonly nullable: boolean;
  readonly default_value: string | null;
  readonly is_primary_key: boolean;
  readonly foreign_key_ref: string | null;
}

export interface IndexInfo {
  readonly name: string;
  readonly columns: readonly string[];
  readonly is_unique: boolean;
  readonly is_primary: boolean;
}

export interface TableSchema {
  readonly columns: readonly ColumnInfo[];
  readonly indexes: readonly IndexInfo[];
}

export interface PaginatedRows {
  readonly rows: readonly Record<string, unknown>[];
  readonly totalCount: number;
  readonly page: number;
  readonly pageSize: number;
}

export interface CreateTableColumn {
  readonly name: string;
  readonly type: string;
  readonly nullable: boolean;
  readonly defaultValue: string;
  readonly isPrimaryKey: boolean;
}

export interface CreateTableRequest {
  readonly name: string;
  readonly columns: readonly CreateTableColumn[];
}

// ---------------------------------------------------------------------------
// Auth types
// ---------------------------------------------------------------------------

export interface AuthUser {
  readonly id: string;
  readonly email: string | null;
  readonly created_at: string;
  readonly last_sign_in_at: string | null;
  readonly email_confirmed_at: string | null;
  readonly phone: string | null;
  readonly raw_app_meta_data: Record<string, unknown> | null;
  readonly raw_user_meta_data: Record<string, unknown> | null;
  readonly is_super_admin: boolean | null;
  readonly banned_until: string | null;
}

export interface AuthUsersResponse {
  readonly users: readonly AuthUser[];
  readonly totalCount: number;
  readonly page: number;
  readonly pageSize: number;
}

export interface CreateAuthUserRequest {
  readonly email: string;
  readonly password: string;
  readonly email_confirm?: boolean;
}

export interface UpdateAuthUserRequest {
  readonly email?: string;
  readonly user_metadata?: Record<string, unknown>;
  readonly banned_until?: string | null;
}

export interface SmtpConfig {
  readonly smtp_host: string | null;
  readonly smtp_port: number;
  readonly smtp_user: string | null;
  readonly smtp_pass: string | null;
  readonly smtp_from: string | null;
  readonly smtp_from_name: string | null;
}

export type AuthProviderName = "google" | "apple";

export interface AuthProvider {
  readonly enabled: boolean;
  readonly client_id: string;
  readonly secret: string;
}

export type AuthProviders = Partial<Record<AuthProviderName, AuthProvider>>;

/** GoTrue sends each text message to this address instead of an SMS provider. */
export interface SmsHook {
  readonly enabled: boolean;
  readonly url: string;
  readonly secret: string;
}

/** What the API returns: never the secret itself. */
export type AuthProvidersView = Partial<
  Record<AuthProviderName, { readonly enabled: boolean; readonly client_id: string; readonly has_secret: boolean }>
>;

export interface AuthSettings extends SmtpConfig {
  readonly site_url: string | null;
  readonly auth_providers: AuthProvidersView;
  readonly auth_sms_hook: { readonly enabled: boolean; readonly url: string; readonly has_secret: boolean } | null;
  /** Adopted projects: these are the real settings, changed outside LiteBase. */
  readonly read_only: boolean;
  readonly auth_enable_signup: boolean;
  readonly auth_autoconfirm: boolean;
  readonly auth_jwt_expiry: number;
  readonly auth_redirect_urls: readonly string[];
}

export interface UpdateAuthSettingsRequest {
  readonly site_url?: string | null;
  /** Leave out a secret to keep the saved one. */
  readonly auth_providers?: Partial<
    Record<AuthProviderName, { readonly enabled: boolean; readonly client_id: string; readonly secret?: string }>
  >;
  readonly auth_sms_hook?: { readonly enabled: boolean; readonly url: string; readonly secret?: string };
  readonly auth_enable_signup?: boolean;
  readonly auth_autoconfirm?: boolean;
  readonly auth_jwt_expiry?: number;
  readonly auth_redirect_urls?: readonly string[];
  readonly smtp_host?: string;
  readonly smtp_port?: number;
  readonly smtp_user?: string;
  readonly smtp_pass?: string;
  readonly smtp_from?: string;
  readonly smtp_from_name?: string;
}
