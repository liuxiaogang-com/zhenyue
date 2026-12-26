export interface DemoLimits {
  limitBytes:number
  maxFileBytes:number
  maxFiles:number
}
export interface DemoSettings extends DemoLimits {
  enabled:boolean
  lifetimeHours:number
  maxSpaces:number
  totalBytes:number
  revision:number
}
export interface DemoUsage extends DemoLimits {
  bytes:number
  reserved:number
  files:number
  pendingFiles:number
}
export type DemoRole='owner'|'editor'|'external'|'guest'
export interface DemoIdentity {
  publicDemo?:boolean
  readOnly?:boolean
  teamId:string
  expiresAt:number
  slot:DemoRole
}
export interface DemoContext extends DemoIdentity, DemoUsage {
  phoneMasked?:string
  roles:{userId:string; name:string; slot:DemoRole}[]
  assetId?:string
  projectId?:string
}
export interface DemoPage extends DemoLimits {
  lifetimeHours:number
  available:boolean
  full:boolean
  canResume:boolean
  signedIn:boolean
}
export interface DemoAdmin {
  readOnly?:boolean
  settings:DemoSettings
  link:string
  bytes:number
  reserved:number
  spaces:{teamId:string;name:string;phoneMasked?:string;createdAt:number;expiresAt:number;bytes:number;reserved:number;files:number;pendingFiles:number;closing:boolean}[]
}

export const demoExtensions=['mp4','mov','webm','mp3','m4a','wav','jpg','jpeg','png','webp'] as const
