export const getAuthToken = (header: string | undefined) => {
  if (!header) return null;
  const token = header
    .trim()
    .replace(/^Bearer\s+/i, "")
    .trim();
  return token || null;
};
