export function isAdmin(req) {
  const key = req.query?.k || req.headers['x-admin-key'];
  const want = process.env.ADMIN_TOKEN;
  return !!want && typeof key === 'string' && key.length === want.length && key === want;
}
