import pg from 'pg'
import { getDatabase } from '../drivers/pg.js'
import { OrganizationRole, PaginatedResult, UserRole } from '@auto-drive/models'

export interface User {
  oauth_provider: string
  oauth_user_id: string
  oauth_username: string
  oauth_avatar_url: string
  role: UserRole
  public_id: string
}

const getUserByPublicId = async (publicId: string): Promise<User | null> => {
  const db = await getDatabase()
  const user = await db.query(
    'SELECT * FROM users.users WHERE public_id = $1',
    [publicId],
  )

  return user.rows.at(0) ?? null
}

const getUsersByPublicIds = async (publicIds: string[]): Promise<User[]> => {
  if (publicIds.length === 0) return []
  
  const db = await getDatabase()
  const placeholders = publicIds.map((_, i) => `$${i + 1}`).join(', ')
  const users = await db.query(
    `SELECT * FROM users.users WHERE public_id IN (${placeholders})`,
    publicIds,
  )

  return users.rows
}

const getUserByOAuthInformation = async (
  oauth_provider: string,
  oauth_user_id: string,
): Promise<User | undefined> => {
  const db = await getDatabase()

  const user = await db.query(
    'SELECT * FROM users.users WHERE oauth_provider = $1 AND oauth_user_id = $2',
    [oauth_provider, oauth_user_id],
  )

  return user.rows.at(0)
}

const getUsersByOAuthUserIds = async (
  oauth_provider: string,
  oauth_user_ids: string[],
  db?: pg.Client,
): Promise<User[]> => {
  const client = db ?? (await getDatabase())
  const users = await client.query<User>(
    'SELECT * FROM users.users WHERE oauth_provider = $1 AND oauth_user_id = ANY($2::text[])',
    [oauth_provider, oauth_user_ids],
  )

  return users.rows
}

const createUser = async (
  oauth_provider: string,
  oauth_user_id: string,
  oauth_username: string | undefined,
  oauth_avatar_url: string | undefined,
  publicId: string,
  role: UserRole,
  db?: pg.Client,
): Promise<User | undefined> => {
  const client = db ?? (await getDatabase())

  const user = await client.query<User>(
    'INSERT INTO users.users (oauth_provider, oauth_user_id, oauth_username, oauth_avatar_url, public_id, role) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
    [
      oauth_provider,
      oauth_user_id,
      oauth_username,
      oauth_avatar_url,
      publicId,
      role,
    ],
  )

  return user.rows.at(0)
}

// Leaves out partner end users, before the limit so they can't crowd out the
// users being looked for.
const searchUsersByPublicId = async (
  publicId: string,
  limit: number,
): Promise<User[]> => {
  const db = await getDatabase()

  const escaped = publicId.replace(/[\\%_]/g, (c) => `\\${c}`)
  const users = await db.query(
    `SELECT u.* FROM users.users u
     WHERE u.public_id ILIKE $1
       AND NOT EXISTS (
         SELECT 1 FROM users.users_organizations m
         WHERE m.oauth_provider = u.oauth_provider
           AND m.oauth_user_id = u.oauth_user_id
           AND m.role = $3
       )
     ORDER BY u.public_id LIMIT $2`,
    [`%${escaped}%`, limit, OrganizationRole.PartnerEndUser],
  )

  return users.rows
}

const updateRole = async (
  oauth_provider: string,
  oauth_user_id: string,
  role: UserRole,
): Promise<User> => {
  const db = await getDatabase()

  const updatedUser = await db.query(
    'UPDATE users.users SET role = $1 WHERE oauth_provider = $2 AND oauth_user_id = $3 RETURNING *',
    [role, oauth_provider, oauth_user_id],
  )

  return updatedUser.rows.at(0)
}

const getAllUsers = async (): Promise<User[]> => {
  // TODO: Paginate when table gets big
  const db = await getDatabase()

  const users = await db.query('SELECT * FROM users.users')

  return users.rows
}

const getPaginatedUsers = async (
  page: number = 1,
  limit: number = 10,
): Promise<PaginatedResult<User>> => {
  const db = await getDatabase()
  const offset = (page - 1) * limit

  // Get total count
  const countResult = await db.query(
    'SELECT COUNT(*) as total FROM users.users',
  )
  const total = parseInt(countResult.rows[0].total)

  // Get paginated users
  const users = await db.query(
    'SELECT * FROM users.users ORDER BY public_id LIMIT $1 OFFSET $2',
    [limit, offset],
  )

  return {
    totalCount: total,
    rows: users.rows,
  }
}

const updateUsername = async (
  oauth_provider: string,
  oauth_user_id: string,
  oauth_username: string,
): Promise<User> => {
  const db = await getDatabase()

  const updatedUser = await db.query(
    'UPDATE users.users SET oauth_username = $1 WHERE oauth_provider = $2 AND oauth_user_id = $3 RETURNING *',
    [oauth_username, oauth_provider, oauth_user_id],
  )

  return updatedUser.rows.at(0)
}

const updateAvatarUrl = async (
  oauth_provider: string,
  oauth_user_id: string,
  oauth_avatar_url: string,
): Promise<User> => {
  const db = await getDatabase()

  const updatedUser = await db.query(
    'UPDATE users.users SET oauth_avatar_url = $1 WHERE oauth_provider = $2 AND oauth_user_id = $3 RETURNING *',
    [oauth_avatar_url, oauth_provider, oauth_user_id],
  )

  return updatedUser.rows.at(0)
}

// Applies only while the row still has the username it was read with, so a
// profile is never written onto a row that has changed since.
const updateProfile = async (
  oauth_provider: string,
  oauth_user_id: string,
  profile: Pick<User, 'oauth_username' | 'oauth_avatar_url'>,
  read_username: string,
): Promise<User | undefined> => {
  const db = await getDatabase()

  const updatedUser = await db.query(
    'UPDATE users.users SET oauth_username = $1, oauth_avatar_url = $2 WHERE oauth_provider = $3 AND oauth_user_id = $4 AND oauth_username IS NOT DISTINCT FROM $5 RETURNING *',
    [
      profile.oauth_username,
      profile.oauth_avatar_url,
      oauth_provider,
      oauth_user_id,
      read_username,
    ],
  )

  return updatedUser.rows.at(0)
}

export const usersRepository = {
  getUserByPublicId,
  getUsersByPublicIds,
  createUser,
  getUserByOAuthInformation,
  getUsersByOAuthUserIds,
  searchUsersByPublicId,
  updateRole,
  getAllUsers,
  updateUsername,
  updateAvatarUrl,
  updateProfile,
  getPaginatedUsers,
}
