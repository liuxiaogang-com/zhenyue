import nodemailer from 'nodemailer'
import tencentcloud from 'tencentcloud-sdk-nodejs-sms'

const {
  SMTP_HOST, SMTP_PORT = '465', SMTP_USER, SMTP_PASS,
  SMS_SECRET_ID, SMS_SECRET_KEY, SMS_APP_ID, SMS_SIGN_NAME, SMS_TEMPLATE_ID,
  SMS_REGION = 'ap-guangzhou', WECHAT_APP_ID, WECHAT_APP_SECRET, PUBLIC_URL
} = process.env
const SMTP_FROM = process.env.SMTP_FROM || SMTP_USER

const base = PUBLIC_URL && URL.canParse(PUBLIC_URL) ? new URL(PUBLIC_URL) : null
export const httpsOnly = base?.protocol === 'https:'
export const channels = {
  email: Boolean(SMTP_HOST && SMTP_USER && SMTP_PASS && SMTP_FROM && /^[1-9]\d{0,4}$/.test(SMTP_PORT) && +SMTP_PORT <= 65535),
  phone: Boolean(SMS_SECRET_ID && SMS_SECRET_KEY && SMS_APP_ID && SMS_SIGN_NAME && SMS_TEMPLATE_ID),
  wechat: Boolean(WECHAT_APP_ID && WECHAT_APP_SECRET && httpsOnly)
}

export async function sendCode(method: 'phone' | 'email', address: string, code: string) {
  if (method === 'email') {
    const smtp = nodemailer.createTransport({
      host: SMTP_HOST, port: +SMTP_PORT, secure: SMTP_PORT === '465',
      requireTLS: true, auth: { user: SMTP_USER, pass: SMTP_PASS },
      connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000,
      disableFileAccess: true, disableUrlAccess: true
    })
    await smtp.sendMail({
      from: SMTP_FROM, to: address, subject: '帧阅 ZhenYue 登录验证码',
      text: `登录验证码为 ${code}，5 分钟内有效。请勿将验证码告诉他人。若非本人操作，请忽略这封邮件。`
    })
    return
  }

  const client = new tencentcloud.sms.v20210111.Client({
    credential: { secretId: SMS_SECRET_ID!, secretKey: SMS_SECRET_KEY! },
    region: SMS_REGION,
    profile: { httpProfile: { reqTimeout: 12 } }
  })
  const result = await client.SendSms({
    PhoneNumberSet: [address], SmsSdkAppId: SMS_APP_ID!, SignName: SMS_SIGN_NAME!,
    TemplateId: SMS_TEMPLATE_ID!, TemplateParamSet: [code]
  })
  if (result.SendStatusSet?.[0]?.Code !== 'Ok') throw new Error('短信平台未受理')
}

export function wechatLoginURL(state: string) {
  const query = new URLSearchParams({
    appid: WECHAT_APP_ID!, scope: 'snsapi_login', response_type: 'code', state,
    redirect_uri: base!.origin + '/api/auth/wechat/callback'
  })
  return `https://open.weixin.qq.com/connect/qrconnect?${query}#wechat_redirect`
}

export async function wechatIdentity(code: string) {
  const query = new URLSearchParams({
    appid: WECHAT_APP_ID!, secret: WECHAT_APP_SECRET!, code, grant_type: 'authorization_code'
  })
  const response = await fetch(`https://api.weixin.qq.com/sns/oauth2/access_token?${query}`, {
    signal: AbortSignal.timeout(12_000), redirect: 'error'
  })
  if (!response.ok) throw new Error('微信授权服务暂不可用')
  const result = await response.json() as { openid?: string; access_token?: string; errcode?: number }
  if (result.errcode || !result.access_token || !result.openid) throw new Error('微信授权失败')
  // An openid belongs to a specific website application. Never merge by nickname or email.
  return WECHAT_APP_ID + '/' + result.openid
}
