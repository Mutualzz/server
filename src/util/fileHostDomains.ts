export const FILE_HOST_DOMAINS = [
  "mega.nz",
  "mega.io",
  "mediafire.com",
  "gofile.io",
  "pixeldrain.com",
  "catbox.moe",
  "krakenfiles.com",
  "terabox.com",
  "teraboxapp.com",
  "1024terabox.com",
  "workupload.com",
  "sendspace.com",
  "uploadhaven.com",
  "files.fm",
  "1fichier.com",
  "rapidgator.net",
  "nitroflare.com",
  "uptobox.com",
  "send.cm",
  "qiwi.gg",
  "buzzheavier.com",
  "fileditch.com",
  "filedot.to",
  "letsupload.io",
  "bunkr.*",
  "bunkrr.*",
  "cyberdrop.*",
  "anonfiles.*",
  "anonfile.*",
];

const MAX_LINKS = 3;
const MAX_OTHER_CHARACTERS = 20;

const markdownLinkPattern = /\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/gi;
const urlPattern = /<?(https?:\/\/[^\s<>]+)>?/gi;

const hostnameOf = (url: string) => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
};

export const fileHostDomainFor = (hostname: string) => {
  const labels = hostname.split(".");

  for (const domain of FILE_HOST_DOMAINS) {
    if (domain.endsWith(".*")) {
      const name = domain.slice(0, -2);
      if (labels.length >= 2 && labels[labels.length - 2] === name)
        return domain;
      continue;
    }

    if (hostname === domain || hostname.endsWith(`.${domain}`)) return domain;
  }

  return null;
};

export const classifyBareLink = (
  content: string | null | undefined,
  attachmentCount: number,
): string[] | null => {
  if (attachmentCount > 0 || !content) return null;

  let otherText = content.replace(markdownLinkPattern, "$1 $2");
  const urls: string[] = [];

  otherText = otherText.replace(urlPattern, (_match, url: string) => {
    urls.push(url);
    return " ";
  });

  if (urls.length === 0 || urls.length > MAX_LINKS) return null;
  if (otherText.replace(/\s+/g, "").length > MAX_OTHER_CHARACTERS) return null;

  const domains = new Set<string>();
  for (const url of urls) {
    const hostname = hostnameOf(url);
    if (!hostname) continue;
    const domain = fileHostDomainFor(hostname);
    if (domain) domains.add(domain);
  }

  return domains.size > 0 ? [...domains] : null;
};
