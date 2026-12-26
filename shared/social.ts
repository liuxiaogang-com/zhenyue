import type { Asset, Folder } from './types.ts'

/** Coordinates relative to the displayed image. Times are seconds in the current version. */
export interface Stroke {
  color: string
  points: [number, number][]
  tool?: 'pen' | 'rect' | 'arrow' | 'ellipse'
}

export interface ReviewComment {
  id: string
  versionId: string
  parentId: string | null
  authorId: string | null
  authorName: string
  guest: boolean
  text: string
  time: number | null
  endTime: number | null
  drawing: Stroke[]
  createdAt: number
  resolved: boolean
  canDelete: boolean
  canResolve: boolean
  /** True for conversations visible to visitors of a particular review link. */
  external: boolean
  visibility: 'internal' | 'project' | 'link'
}

export interface GuestFeedback {
  id: string
  visitorCode?: string
  guestName: string
  assetId: string
  assetName: string
  versionId: string
  versionNumber: number
  decision: 'approved' | 'changes'
  note: string
  createdAt: number
}

export interface ApprovalReviewer {
  id: string
  name: string
  decision: 'pending' | 'approved' | 'changes'
  note: string
  decidedAt: number | null
}

export interface Approval {
  id: string
  versionId: string
  status: 'pending' | 'approved' | 'changes' | 'cancelled'
  note: string
  creatorId: string
  creatorName: string
  createdAt: number
  canCancel: boolean
  canDecide: boolean
  reviewers: ApprovalReviewer[]
}

export interface ApprovalItem extends Approval {
  projectId: string
  projectName: string
  assetId: string
  assetName: string
  versionNumber: number
}

/** GET /api/versions/:versionId/review. Public review requests also pass ?share=TOKEN.
 * POST .../comments { text, time?, endTime?, drawing?, parentId?, guestName?, visibility? }
 * POST .../feedback?share=TOKEN { guestName, decision:'approved'|'changes', note? }
 * PATCH /api/comments/:id { resolved } or DELETE /api/comments/:id
 * POST .../approvals { reviewerIds, note? }
 * POST /api/approvals/:id/decide { decision: 'approved'|'changes'|'cancelled', note? }
 * The mutation endpoints return {ok:true}. Refresh the review after a change.
 */
export interface ReviewData {
  comments: ReviewComment[]
  approvals: Approval[]
  canComment: boolean
  canSubmit: boolean
  canChooseVisibility: boolean
  canFeedback: boolean
  feedback: GuestFeedback[]
  watermarkText: string
  reviewers: { id: string; name: string }[]
}

/** GET /api/teams/:teamId/shares, POST same route to create a link.
 * PATCH /api/shares/:id accepts title, allowComment, allowDownload, expiresAt,
 * password ('' to remove). DELETE revokes access, retaining usage counters.
 */
export interface ShareOptions {
  versionId: string | null
  versionNumber: number | null
  allVersions: boolean
  watermark: boolean
  allowFeedback: boolean
}
export interface ShareLink extends ShareOptions {
  id: string
  token: string
  title: string
  projectId: string
  projectName: string
  assetId: string | null
  folderId: string | null
  targetName: string
  mode: 'review' | 'collect'
  allowComment: boolean
  allowDownload: boolean
  protected: boolean
  expiresAt: number | null
  createdAt: number
  creatorName: string
  revoked: boolean
  unavailable: boolean
  canManage: boolean
  canShareHistory: boolean
  visits: number
  downloads: number
  uploads: number
  versions: { id: string; number: number }[]
  feedback: GuestFeedback[]
}

/** POST /api/public/:token/open { password? }. Use same-origin credentials. */
export interface PublicShare extends ShareOptions {
  maxFileBytes?: number
  title: string
  mode: 'review' | 'collect'
  allowComment: boolean
  allowDownload: boolean
  expiresAt: number | null
  projectId: string
  assetId: string | null
  folderId: string | null
  assets: Asset[]
  folders: Folder[]
  watermarkText: string
}
