export interface UserFlatSqlRow extends Record<string, unknown> {
  id: string;
  email: string;
  first_name: string;
  last_name: string;
  is_active: boolean;
  created_at_utc: Date | string;
  role_name: string | null;
}
