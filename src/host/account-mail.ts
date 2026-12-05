export function accountMailOptions(key = process.env.MOEW_RESEND_API_KEY, sender = process.env.MOEW_MAIL_FROM) {
  const apiKey = key?.trim()
  const from = sender?.trim()
  if (!apiKey || !from) return {}

  async function send(to: string, token: string, action: string) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from, to: [to], subject: '喵朵朵 · ' + action,
        text: `你的${action}验证码是：\n\n${token}\n\n30 分钟内有效。如果你没有发起请求，可以忽略此邮件。`,
      }),
      signal: AbortSignal.timeout(5000),
    })
    await response.body?.cancel()
    if (!response.ok) throw new Error('账号邮件服务 HTTP ' + response.status)
  }

  return {
    deliverVerification: (email: string, token: string) => send(email, token, '邮箱验证'),
    deliverPasswordReset: (email: string, token: string) => send(email, token, '密码重置'),
  }
}
