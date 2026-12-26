import type {Role} from './types.ts'

// Whole bytes and original-file counts. A value of zero disables that configured limit.
export interface Limits {
  limitBytes: number
  limitFiles: number
  maxFileBytes: number
}

export interface Usage extends Limits {
  bytes: number
  files: number
  reserved: number
  reservedFiles: number
}

export interface MemberUsage extends Usage {
  id: string
  name: string
  role: Role
  external: boolean
  override: Limits | null
}

export interface TeamQuota extends Usage {
  id: string
  name: string
  revision: number
  memberBytes: number
  memberFiles: number
  members: MemberUsage[]
  uploads: {
    id: string
    updatedAt: number
    size: number
    offset: number
    ownerId: string | null
    ownerName: string | null
  }[]
}

export interface QuotaPatch extends Limits {
  revision: number
  memberBytes: number
  memberFiles: number
  overrides?: {userId: string; override: Limits | null}[]
}
