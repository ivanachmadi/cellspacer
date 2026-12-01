// Best-effort device identification for the connected-devices display.
export function deviceKind(ua) {
    if (/iPhone|Android.*Mobile|Windows Phone|\bMobile\b/i.test(ua)) return "Phone";
    if (/iPad|Tablet|Android/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) return "Tablet";
    return "Computer";
  }

export function deviceOperatingSystem(ua, platform) {
    if (/Android/i.test(`${platform} ${ua}`)) return "Android";
    if (/iPhone|iPad|iPod|CPU (?:iPhone )?OS/i.test(ua) || /iPhone|iPad|iPod/i.test(platform) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) return "iOS";
    if (/Windows|Win32|Win64/i.test(`${platform} ${ua}`)) return "Windows";
    if (/CrOS|Chrome OS/i.test(`${platform} ${ua}`)) return "ChromeOS";
    if (/Macintosh|Mac OS|macOS/i.test(`${platform} ${ua}`)) return "macOS";
    if (/Linux/i.test(`${platform} ${ua}`)) return "Linux";
    return "";
  }

export function browserName(ua, brands) {
    if (/SamsungBrowser\//i.test(ua)) return "Samsung Internet";
    if (/EdgA?\/|EdgiOS\//i.test(ua)) return "Microsoft Edge";
    if (/OPR\/|OPT\//i.test(ua)) return "Opera";
    if (/FxiOS\/|Firefox\//i.test(ua)) return "Firefox";
    if (/CriOS\/|Chrome\//i.test(ua)) return "Google Chrome";
    if (/Safari\//i.test(ua) || /Version\/.*Safari/i.test(ua)) return "Safari";
    const brandList = brands.map((item) => item.brand).join(" ");
    if (/Microsoft Edge/i.test(brandList)) return "Microsoft Edge";
    if (/Google Chrome/i.test(brandList)) return "Google Chrome";
    if (/Firefox/i.test(brandList)) return "Firefox";
    if (/Opera/i.test(brandList)) return "Opera";
    if (/Safari/i.test(brandList)) return "Safari";
    return "";
  }

export function modelFromUserAgent(ua) {
    if (/iPhone/i.test(ua)) return "iPhone";
    if (/iPad/i.test(ua)) return "iPad";
    if (!/Android/i.test(ua)) return "";
    const match = ua.match(/Android[^;)]*;\s*([^;)]+)/i);
    if (!match) return "";
    const model = match[1].replace(/\s+Build\/.*$/i, "").replace(/,.*$/, "").trim();
    return /^(?:k|unknown|android|mobile|wv)$/i.test(model) ? "" : model;
  }

export function modelName(model) {
    const cleaned = String(model || "").trim().replace(/\s+Build\/.*$/i, "");
    return /^(?:k|unknown|android|mobile|wv)$/i.test(cleaned) ? "" : cleaned;
  }


