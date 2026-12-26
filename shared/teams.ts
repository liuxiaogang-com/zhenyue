import type { Access, Member, Role } from './types.ts'

export type Override = 'inherit' | 'deny' | Access

export interface ProjectOption {
  projectId: string
  name: string
  private: boolean
}

export interface ProjectSummary extends ProjectOption {
  override: Override
  effective: Access
}

export interface ProjectMember extends Member {
  override: Override
  effective: Access
}

export interface ProjectAccess {
  projectId: string
  private: boolean
  members: ProjectMember[]
}

export interface TeamInvite {
  id: string
  token: string
  role: Role
  external: boolean
  projectId: string | null
  projectName: string | null
  permissions: Access | null
  expiresAt: number
  creator: string
  trial?: boolean
  trialExpiresAt?: number
}

export interface InvitePreview extends Omit<TeamInvite, 'token'> {
  teamId: string
  teamName: string
  currentRole: Role | null
  currentExternal: boolean
}

export interface NewInvite {
  role: Role
  days: number
  external?: boolean
  projectId?: string | null
  permissions?: Access | null
}
