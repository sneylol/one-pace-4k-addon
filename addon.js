const http = require("http");
const url = require("url");
const fs = require("fs");
const path = require("path");
const axios = require("axios");

// ============================================================
// One Pace 4K — Stremio Addon (v5.0.0)
// ============================================================

const BASE_URL = "https://onepace4k.duckdns.org";
const POSTER_URL = `${BASE_URL}/images/poster.jpg`;
const BACKGROUND_URL = `${BASE_URL}/images/background.jpg`;
const LOGO_URL = `${BASE_URL}/images/logo.jpg`;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || null;

// ── Structured Logging ──────────────────────────────────────
function log(level, msg) {
    const ts = new Date().toISOString();
    const line = `${ts} [${level}] ${msg}`;
    if (level === "ERROR") {
        console.error(line);
    } else {
        console.log(line);
    }
}

// ── Rate Limiter ────────────────────────────────────────────
const rateLimitStore = {};
const RATE_LIMIT_WINDOW = 60000; // 1 minute
const RATE_LIMIT_MAX = 30;       // 30 requests per minute per IP

function isRateLimited(ip) {
    const now = Date.now();
    if (!rateLimitStore[ip]) {
        rateLimitStore[ip] = { count: 1, resetAt: now + RATE_LIMIT_WINDOW };
        return false;
    }
    const entry = rateLimitStore[ip];
    if (now > entry.resetAt) {
        entry.count = 1;
        entry.resetAt = now + RATE_LIMIT_WINDOW;
        return false;
    }
    entry.count++;
    return entry.count > RATE_LIMIT_MAX;
}

// Clean up stale entries every 5 minutes
setInterval(() => {
    const now = Date.now();
    for (const ip of Object.keys(rateLimitStore)) {
        if (now > rateLimitStore[ip].resetAt) {
            delete rateLimitStore[ip];
        }
    }
}, 300000);

// ── RD Link Cache (TTL) ────────────────────────────────────
const rdLinkCache = {};
const RD_LINK_TTL = 4 * 60 * 60 * 1000; // 4 hours

function getCachedRDLink(rdApiKey, infoHash, fileIdx) {
    const key = `${rdApiKey}:${infoHash.toLowerCase()}:${fileIdx}`;
    const entry = rdLinkCache[key];
    if (entry && Date.now() < entry.expiresAt) {
        return entry.url;
    }
    if (entry) delete rdLinkCache[key];
    return null;
}

function setCachedRDLink(rdApiKey, infoHash, fileIdx, url) {
    const key = `${rdApiKey}:${infoHash.toLowerCase()}:${fileIdx}`;
    rdLinkCache[key] = { url, expiresAt: Date.now() + RD_LINK_TTL };
}

// ── Persistent Duration Cache ───────────────────────────────
const durationCache = {};
const cachePath = path.join(__dirname, "durations.json");

function loadDurationCache() {
    try {
        if (fs.existsSync(cachePath)) {
            Object.assign(durationCache, JSON.parse(fs.readFileSync(cachePath, "utf8")));
            log("INFO", `Loaded ${Object.keys(durationCache).length} cached durations from durations.json`);
        }
    } catch (e) {
        log("ERROR", `Failed to load durations.json cache: ${e.message}`);
    }
}
loadDurationCache();

function saveDurationCache() {
    try {
        fs.writeFileSync(cachePath, JSON.stringify(durationCache, null, 2), "utf8");
    } catch (e) {
        log("ERROR", `Failed to save durations.json cache: ${e.message}`);
    }
}

// ── Load Decoupled Metadata ─────────────────────────────────
let ARCS = [];
function loadMetadata() {
    try {
        const metaPath = path.join(__dirname, "metadata.json");
        ARCS = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        return true;
    } catch (e) {
        log("ERROR", `CRITICAL: Failed to load metadata.json! ${e.message}`);
        return false;
    }
}
loadMetadata();

// ── Subtitle Syncing & Conversion ──────────────────────────
let SUBTITLE_FILES = [];
const subRegex = /^\[One Pace\]\[(.*?)\] (.*?) (\d+) \[(.*?)\](?: (.*?))?\.ass$/;
const LANG_MAP = {
    "Deutsch": "German",
    "Espanol": "Spanish",
    "Italian": "Italian",
    "Arabic": "Arabic",
    "Portuguese": "Portuguese",
    "French": "French",
    "English": "English"
};

function normalizeLang(lang) {
    return LANG_MAP[lang] || lang;
}

async function syncSubtitlesList() {
    // Attempt local cache load first
    try {
        const localCachePath = path.join(__dirname, "final_subs.json");
        if (fs.existsSync(localCachePath)) {
            SUBTITLE_FILES = JSON.parse(fs.readFileSync(localCachePath, "utf8"));
            log("INFO", `Loaded ${SUBTITLE_FILES.length} cached subtitle files from final_subs.json`);
        }
    } catch (e) {
        log("ERROR", `Failed to load cached final_subs.json: ${e.message}`);
    }

    try {
        log("INFO", "Syncing latest subtitles file list from GitHub...");
        const res = await axios.get("https://api.github.com/repos/one-pace/one-pace-public-subtitles/contents/main/Release/Final%20Subs", {
            headers: { "User-Agent": "OnePace4K-Addon" },
            timeout: 10000
        });
        if (Array.isArray(res.data)) {
            SUBTITLE_FILES = res.data;
            fs.writeFileSync(path.join(__dirname, "final_subs.json"), JSON.stringify(SUBTITLE_FILES, null, 2), "utf8");
            log("INFO", `Synced ${SUBTITLE_FILES.length} subtitle files from GitHub.`);
            return true;
        }
    } catch (e) {
        log("WARN", `Could not sync subtitles list from GitHub (using cached/empty): ${e.message}`);
    }
    return SUBTITLE_FILES.length > 0;
}
syncSubtitlesList().catch(() => {});

function findSubtitlesForEpisode(arcName, episodeNum) {
    const normalizedArc = arcName.toLowerCase().replace(/[^a-z0-9]/g, '');
    const matches = [];
    
    for (const file of SUBTITLE_FILES) {
        const m = file.name.match(subRegex);
        if (m) {
            const subArc = m[2];
            const subEp = parseInt(m[3]);
            const subRes = m[4];
            const subLang = m[5] ? m[5].trim() : "English";
            
            const normalizedSubArc = subArc.toLowerCase().replace(/[^a-z0-9]/g, '');
            
            if (normalizedSubArc === normalizedArc && subEp === episodeNum) {
                matches.push({
                    name: file.name,
                    downloadUrl: file.download_url,
                    lang: subLang,
                    res: subRes
                });
            }
        }
    }
    return matches;
}

function assTimeToVtt(assTime) {
    const parts = assTime.split(':');
    if (parts.length < 3) return "00:00:00.000";
    let h = parts[0];
    let m = parts[1];
    let sParts = parts[2].split('.');
    let s = sParts[0];
    let cs = sParts[1] || "00";
    
    h = h.padStart(2, '0');
    m = m.padStart(2, '0');
    s = s.padStart(2, '0');
    let ms = cs.padEnd(3, '0').substring(0, 3);
    
    return `${h}:${m}:${s}.${ms}`;
}

function assToVtt(assContent) {
    const lines = assContent.split(/\r?\n/);
    let vtt = "WEBVTT\n\n";
    let index = 1;
    
    for (const line of lines) {
        if (line.startsWith("Dialogue:")) {
            let commaCount = 0;
            let splitIdx = -1;
            for (let i = 0; i < line.length; i++) {
                if (line[i] === ',') {
                    commaCount++;
                    if (commaCount === 9) {
                        splitIdx = i;
                        break;
                    }
                }
            }
            if (splitIdx === -1) continue;
            
            const meta = line.substring(0, splitIdx).split(',');
            const textRaw = line.substring(splitIdx + 1);
            
            const start = assTimeToVtt(meta[1].trim());
            const end = assTimeToVtt(meta[2].trim());
            
            let text = textRaw
                .replace(/\{.*?\}/g, '')
                .replace(/\\N/g, '\n')
                .replace(/\\n/g, '\n')
                .replace(/\\h/g, ' ')
                .trim();
                
            vtt += `${index}\n${start} --> ${end}\n${text}\n\n`;
            index++;
        }
    }
    return vtt;
}

function formatDuration(seconds) {
    if (!seconds || seconds <= 0) return null;
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    return h > 0 ? `${h}h ${m}m` : `${m} min`;
}

// Fetch durations for all files in a torrent via RD streaming API
async function fetchAllDurations(rdApiKey, infoHash) {
    const hashLower = infoHash.toLowerCase();
    const cachedCount = Object.keys(durationCache).filter(k => k.startsWith(hashLower)).length;
    if (cachedCount >= 20) {
        log("INFO", `[Crawl] Already cached ${cachedCount} durations. Skipping background crawl.`);
        return;
    }

    log("INFO", `[Crawl] Starting background crawl for hash ${hashLower}...`);

    try {
        const torrentsRes = await axios.get(
            "https://api.real-debrid.com/rest/1.0/torrents?limit=100",
            { headers: { Authorization: `Bearer ${rdApiKey}` }, timeout: 15000 }
        );

        const torrent = torrentsRes.data.find(t => t.hash && t.hash.toLowerCase() === hashLower);
        if (!torrent) {
            log("INFO", `[Crawl] Torrent not found in history for hash ${hashLower}.`);
            return;
        }

        log("INFO", `[Crawl] Found torrent ID ${torrent.id}. Fetching details...`);
        const infoRes = await axios.get(
            `https://api.real-debrid.com/rest/1.0/torrents/info/${torrent.id}`,
            { headers: { Authorization: `Bearer ${rdApiKey}` }, timeout: 15000 }
        );

        const links = infoRes.data.links;
        if (!links) {
            log("INFO", "[Crawl] No links list found in torrent info.");
            return;
        }

        log("INFO", `[Crawl] Torrent has ${links.length} files. Scanning...`);
        let cacheUpdated = false;
        for (let i = 0; i < links.length; i++) {
            const cacheKey = `${hashLower}:${i}`;
            if (durationCache[cacheKey]) continue;

            try {
                log("INFO", `[Crawl] Fetching duration for file index ${i}...`);
                const unres = await axios.post(
                    "https://api.real-debrid.com/rest/1.0/unrestrict/link",
                    `link=${encodeURIComponent(links[i])}`,
                    {
                        headers: { Authorization: `Bearer ${rdApiKey}`, "Content-Type": "application/x-www-form-urlencoded" },
                        timeout: 10000
                    }
                );

                try {
                    const mediaRes = await axios.get(
                        `https://api.real-debrid.com/rest/1.0/streaming/mediaInfos/${unres.data.id}`,
                        { headers: { Authorization: `Bearer ${rdApiKey}` }, timeout: 10000 }
                    );

                    const mediaData = mediaRes.data;
                    if (mediaData && typeof mediaData === "object") {
                        let duration = mediaData.duration || null;
                        if (!duration) {
                            for (const key of Object.keys(mediaData)) {
                                const entry = mediaData[key];
                                if (entry && entry.duration) {
                                    duration = entry.duration;
                                    break;
                                }
                                if (entry && typeof entry === "object") {
                                    for (const subKey of Object.keys(entry)) {
                                        if (entry[subKey] && entry[subKey].duration) {
                                            duration = entry[subKey].duration;
                                            break;
                                        }
                                    }
                                    if (duration) break;
                                }
                            }
                        }
                        if (duration) {
                            durationCache[cacheKey] = duration;
                            cacheUpdated = true;
                            log("INFO", `[Crawl] Cached file ${i} duration: ${formatDuration(duration)}`);
                        }
                    }
                } catch (mediaErr) {
                    log("WARN", `[Crawl] MediaInfo check failed for index ${i}: ${mediaErr.message}`);
                }

                await new Promise(r => setTimeout(r, 400));
            } catch (e) {
                log("WARN", `[Crawl] Unrestrict failed for index ${i}: ${e.message}`);
            }
        }
        if (cacheUpdated) {
            saveDurationCache();
            log("INFO", "[Crawl] durations.json cache updated successfully.");
        }
    } catch (e) {
        log("ERROR", `[Crawl] Fatal error in fetchAllDurations: ${e.response?.data || e.message}`);
    }
}

// ── Real-Debrid Core ────────────────────────────────────────
async function getRDStreamLink(rdApiKey, infoHash, fileIdx) {
    try {
        const hashLower = infoHash.toLowerCase();

        // Check RD link cache first
        const cachedUrl = getCachedRDLink(rdApiKey, infoHash, fileIdx);
        if (cachedUrl) {
            log("INFO", `[RD] Cache hit for ${hashLower}:${fileIdx}`);
            const cacheKey = `${hashLower}:${fileIdx}`;
            const duration = durationCache[cacheKey] || null;
            return { url: cachedUrl, duration, status: "downloaded" };
        }

        // 1. Check if the torrent already exists in their list
        const torrentsRes = await axios.get(
            "https://api.real-debrid.com/rest/1.0/torrents?limit=100",
            { headers: { Authorization: `Bearer ${rdApiKey}` }, timeout: 10000 }
        );

        let torrent = torrentsRes.data.find(t => t.hash && t.hash.toLowerCase() === hashLower);

        // 2. If it does not exist, add it
        if (!torrent) {
            const magnetLink = `magnet:?xt=urn:btih:${infoHash}`;
            const addRes = await axios.post(
                "https://api.real-debrid.com/rest/1.0/torrents/addMagnet",
                `magnet=${encodeURIComponent(magnetLink)}`,
                {
                    headers: { Authorization: `Bearer ${rdApiKey}`, "Content-Type": "application/x-www-form-urlencoded" },
                    timeout: 10000
                }
            );

            const torrentId = addRes.data.id;
            const tInfo = await axios.get(
                `https://api.real-debrid.com/rest/1.0/torrents/info/${torrentId}`,
                { headers: { Authorization: `Bearer ${rdApiKey}` }, timeout: 10000 }
            );

            if (tInfo.data.status === "waiting_files_selection") {
                await axios.post(
                    `https://api.real-debrid.com/rest/1.0/torrents/selectFiles/${torrentId}`,
                    "files=all",
                    {
                        headers: { Authorization: `Bearer ${rdApiKey}`, "Content-Type": "application/x-www-form-urlencoded" },
                        timeout: 10000
                    }
                );
            }

            const retryRes = await axios.get(
                "https://api.real-debrid.com/rest/1.0/torrents?limit=100",
                { headers: { Authorization: `Bearer ${rdApiKey}` }, timeout: 10000 }
            );
            torrent = retryRes.data.find(t => t.hash && t.hash.toLowerCase() === hashLower);
        }

        if (!torrent) return { url: null, duration: null, status: "error" };

        // Fetch torrent details
        const infoRes = await axios.get(
            `https://api.real-debrid.com/rest/1.0/torrents/info/${torrent.id}`,
            { headers: { Authorization: `Bearer ${rdApiKey}` }, timeout: 10000 }
        );

        const status = infoRes.data.status;

        // Select files if torrent is waiting selection
        if (status === "waiting_files_selection") {
            await axios.post(
                `https://api.real-debrid.com/rest/1.0/torrents/selectFiles/${torrent.id}`,
                "files=all",
                {
                    headers: { Authorization: `Bearer ${rdApiKey}`, "Content-Type": "application/x-www-form-urlencoded" },
                    timeout: 10000
                }
            );
            return { url: null, duration: null, status: "selecting" };
        }

        if (status !== "downloaded") {
            return { url: null, duration: null, status: status };
        }

        const links = infoRes.data.links;
        if (!links || fileIdx >= links.length) {
            return { url: null, duration: null, status: "error" };
        }

        // Unrestrict link
        const unrestrictRes = await axios.post(
            "https://api.real-debrid.com/rest/1.0/unrestrict/link",
            `link=${encodeURIComponent(links[fileIdx])}`,
            {
                headers: { Authorization: `Bearer ${rdApiKey}`, "Content-Type": "application/x-www-form-urlencoded" },
                timeout: 10000
            }
        );

        const downloadUrl = unrestrictRes.data.download;
        const unrestrictedId = unrestrictRes.data.id;

        // Cache the unrestricted link
        setCachedRDLink(rdApiKey, infoHash, fileIdx, downloadUrl);

        // Fetch and cache duration if not cached
        const cacheKey = `${hashLower}:${fileIdx}`;
        let duration = durationCache[cacheKey] || null;

        if (!duration && unrestrictedId) {
            try {
                const mediaRes = await axios.get(
                    `https://api.real-debrid.com/rest/1.0/streaming/mediaInfos/${unrestrictedId}`,
                    { headers: { Authorization: `Bearer ${rdApiKey}` }, timeout: 5000 }
                );
                const mediaData = mediaRes.data;
                if (mediaData && typeof mediaData === "object") {
                    duration = mediaData.duration || null;
                    if (!duration) {
                        for (const key of Object.keys(mediaData)) {
                            const entry = mediaData[key];
                            if (entry && entry.duration) { duration = entry.duration; break; }
                            if (entry && typeof entry === "object") {
                                for (const subKey of Object.keys(entry)) {
                                    if (entry[subKey] && entry[subKey].duration) { duration = entry[subKey].duration; break; }
                                }
                                if (duration) break;
                            }
                        }
                    }
                    if (duration) {
                        durationCache[cacheKey] = duration;
                        saveDurationCache();
                    }
                }
            } catch (e) {
                // Ignore mediaInfo errors
            }
        }

        // Start background async metadata crawl
        fetchAllDurations(rdApiKey, infoHash).catch(() => {});

        return { url: downloadUrl, duration, status: "downloaded" };
    } catch (e) {
        const errCode = e.response?.data?.error_code;
        if (errCode === 8) return { url: null, duration: null, status: "bad_token" };
        return { url: null, duration: null, status: "api_error" };
    }
}

// ── Handlers ──────────────────────────────────────────────────
function buildManifest() {
    return {
        id: "community.onepace4k.v5",
        version: "5.1.0",
        name: "One Pace 4K",
        description: "Stream One Pace in stunning 4K AI-upscaled quality via Real-Debrid.",
        logo: LOGO_URL,
        background: BACKGROUND_URL,
        resources: ["catalog", "meta", "stream", "subtitles"],
        types: ["series"],
        catalogs: [{ type: "series", id: "onepace_4k_catalog", name: "One Pace 4K" }],
        idPrefixes: ["op4k5_"],
        behaviorHints: { configurable: true, configurationRequired: false },
        stremioAddonsConfig: {
            issuer: "https://stremio-addons.net",
            signature: "eyJhbGciOiJkaXIiLCJlbmMiOiJBMTI4Q0JDLUhTMjU2In0..amJTi_XNaU2lON4vknwsIg.UU0vVDHQL4Nl4s22N0wwTs3zdWMJAA6yPr_CRfZRFPHDNByOliG_jciYoOTNSdLdxEPo_OCcc-eC6Ct_y20NWff9tqfe7JDjDSliGKlRCYUXune_EwVZjOec22p19xVW.0Ls1A8OmGvbbsIoHDw0FPw"
        }
    };
}

function handleCatalog(type, id) {
    if (type === "series" && id === "onepace_4k_catalog") {
        return {
            metas: [{
                id: "op4k5_series",
                type: "series",
                name: "One Pace 4K",
                poster: POSTER_URL,
                posterShape: "poster",
                description: "The definitive 4K AI-upscaled One Pace experience. No filler, no pacing issues — just Oda's story in stunning 2160p.",
                genres: ["Anime", "Action", "Adventure", "4K"],
                logo: LOGO_URL,
                background: BACKGROUND_URL
            }]
        };
    }
    return { metas: [] };
}

function handleMeta(type, id) {
    if (type === "series" && id === "op4k5_series") {
        loadMetadata();
        const videos = [];
        for (const arc of ARCS) {
            for (const ep of arc.episodes) {
                const cacheKey = `${arc.infoHash.toLowerCase()}:${ep.fileIdx}`;
                const dur = durationCache[cacheKey] ? formatDuration(durationCache[cacheKey]) : ep.duration;
                const durStr = dur ? ` · ${dur}` : "";

                const video = {
                    id: `op4k5_series:${arc.season}:${ep.num}`,
                    title: ep.title,
                    season: arc.season,
                    episode: ep.num,
                    overview: `${ep.overview}\n\nManga Chapters: ${ep.chapters} · ${ep.size}${durStr}`,
                    thumbnail: `${BASE_URL}/images/thumbnails/s${arc.season}_ep${ep.num}.jpg`,
                    available: true
                };

                videos.push(video);
            }
        }
        return {
            meta: {
                id: "op4k5_series",
                type: "series",
                name: "One Pace 4K",
                poster: POSTER_URL,
                posterShape: "poster",
                background: BACKGROUND_URL,
                logo: LOGO_URL,
                description: "One Pace is a fan edit that removes filler and pacing issues from the One Piece anime, creating a tighter, more faithful adaptation of Eiichiro Oda's manga. AI-upscaled to 4K from Blu-ray source with English subtitles.",
                genres: ["Anime", "Action", "Adventure", "Shōnen"],
                videos: videos
            }
        };
    }
    return { meta: {} };
}

async function handleStream(type, id, rdApiKey) {
    if (type === "series" && id.startsWith("op4k5_series:")) {
        const parts = id.split(":");
        const season = parseInt(parts[1]);
        const episodeNum = parseInt(parts[2]);

        const arc = ARCS.find(a => a.season === season);
        if (!arc) return { streams: [] };
        const episode = arc.episodes.find(e => e.num === episodeNum);
        if (!episode) return { streams: [] };

        const streams = [];

        if (rdApiKey) {
            const rd = await getRDStreamLink(rdApiKey, arc.infoHash, episode.fileIdx);
            
            if (rd.status === "bad_token") {
                streams.push({
                    name: "One Pace 4K",
                    title: `Real-Debrid: Invalid or Expired API key!\nPlease reconfigure your key at /configure`,
                    externalUrl: `${BASE_URL}/configure`
                });
            } else if (rd.status === "downloading" || rd.status === "selecting") {
                streams.push({
                    name: "One Pace 4K",
                    title: `File is caching on Real-Debrid (Status: ${rd.status})\nPlease try again in a few minutes.`,
                    externalUrl: `${BASE_URL}/configure`
                });
            } else if (rd.url) {
                const dur = rd.duration ? formatDuration(rd.duration) : episode.duration;
                const durStr = dur ? ` · ${dur}` : "";
                streams.push({
                    name: "One Pace 4K",
                    title: `▶ ${episode.title}\n🎬 2160p · AI Upscaled · English Subs\n📦 ${episode.size}${durStr} · Ch. ${episode.chapters}\n☁️ Real-Debrid`,
                    url: rd.url,
                    behaviorHints: { notWebReady: true, bingeGroup: `onepace4k-s${season}` }
                });
            }
        }

        return { streams };
    }
    return { streams: [] };
}

// ── HTTP Server ───────────────────────────────────────────────
const PORT = 7000;

function sendJSON(res, data, cacheSeconds) {
    const headers = {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "*"
    };

    if (cacheSeconds === 0) {
        headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0";
        headers["Pragma"] = "no-cache";
        headers["Expires"] = "0";
    } else {
        headers["Cache-Control"] = `max-age=${cacheSeconds}, public`;
    }

    res.writeHead(200, headers);
    res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
        res.writeHead(200, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "*" });
        res.end();
        return;
    }

    // Rate limiting
    const clientIP = req.headers["x-real-ip"] || req.headers["x-forwarded-for"] || req.socket.remoteAddress;
    if (isRateLimited(clientIP)) {
        log("WARN", `Rate limited: ${clientIP}`);
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "60" });
        res.end(JSON.stringify({ error: "Too many requests. Try again in 1 minute." }));
        return;
    }

    const parsedUrl = url.parse(req.url, true);
    const pathname = decodeURIComponent(parsedUrl.pathname);

    if (pathname === "/" || pathname === "/configure") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(getConfigPage());
        return;
    }

    let rdApiKey = null;
    let routePath = pathname;
    const segments = pathname.split("/").filter(Boolean);
    const knownRoutes = ["manifest.json", "catalog", "meta", "stream", "configure", "v5", "verify-key", "admin", "subtitles"];

    if (segments.length > 0 && !knownRoutes.includes(segments[0])) {
        rdApiKey = segments[0];
        routePath = "/" + segments.slice(1).join("/");
    }

    // Strip optional cache-busting prefix like /v5 or /v5/
    if (routePath.startsWith("/v5")) {
        routePath = routePath.substring(3);
        if (!routePath.startsWith("/")) {
            routePath = "/" + routePath;
        }
    }

    // WebVTT Subtitle Conversion Endpoint
    const vttMatch = routePath.match(/^\/subtitles\/v5\/(\d+)\/(\d+)\/([^/]+?)\.vtt$/);
    if (vttMatch) {
        const season = parseInt(vttMatch[1]);
        const episodeNum = parseInt(vttMatch[2]);
        const filename = decodeURIComponent(vttMatch[3]);
        
        const file = SUBTITLE_FILES.find(f => f.name === filename);
        if (!file || !file.download_url) {
            res.writeHead(404, { "Content-Type": "text/plain" });
            res.end("Subtitle file not found");
            return;
        }
        
        try {
            log("INFO", `[VTT] Fetching and converting subtitle: ${filename}`);
            const githubRes = await axios.get(file.download_url, { timeout: 10000 });
            const assContent = githubRes.data;
            const vttContent = assToVtt(assContent);
            
            res.writeHead(200, {
                "Content-Type": "text/vtt; charset=utf-8",
                "Access-Control-Allow-Origin": "*",
                "Cache-Control": "max-age=86400, public"
            });
            res.end(vttContent);
        } catch (e) {
            log("ERROR", `[VTT] Conversion failed for ${filename}: ${e.message}`);
            res.writeHead(500, { "Content-Type": "text/plain" });
            res.end("Internal server error during conversion");
        }
        return;
    }

    // Admin reload endpoint
    if (routePath === "/admin/reload") {
        const token = parsedUrl.query.token;
        if (!ADMIN_TOKEN || token !== ADMIN_TOKEN) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Forbidden" }));
            return;
        }
        const success = loadMetadata();
        await syncSubtitlesList().catch(() => {});
        if (success) {
            const arcNames = ARCS.map(a => `${a.name} (S${a.season}, ${a.episodes.length} eps)`);
            log("INFO", `[Admin] Metadata reloaded: ${arcNames.join(", ")}`);
            return sendJSON(res, { success: true, arcs: arcNames, totalEpisodes: ARCS.reduce((s, a) => s + a.episodes.length, 0), subtitlesCount: SUBTITLE_FILES.length }, 0);
        } else {
            return sendJSON(res, { success: false, error: "Failed to parse metadata.json" }, 0);
        }
    }

    // API Key Validator Route
    if (routePath === "/verify-key") {
        const key = parsedUrl.query.key;
        if (!key) return sendJSON(res, { valid: false, error: "Missing key" }, 0);
        try {
            const check = await axios.get("https://api.real-debrid.com/rest/1.0/user", {
                headers: { Authorization: `Bearer ${key}` },
                timeout: 6000
            });
            if (check.data && check.data.id) {
                return sendJSON(res, { valid: true, username: check.data.username }, 0);
            }
        } catch (e) {
            // Check failed
        }
        return sendJSON(res, { valid: false }, 0);
    }

    if (routePath === "/manifest.json") return sendJSON(res, buildManifest(), 0);
    
    const catalogMatch = routePath.match(/^\/catalog\/(\w+)\/([^/]+?)(?:\.json)?$/);
    if (catalogMatch) return sendJSON(res, handleCatalog(catalogMatch[1], catalogMatch[2]), 0);

    const metaMatch = routePath.match(/^\/meta\/(\w+)\/([^/]+?)(?:\.json)?$/);
    if (metaMatch) return sendJSON(res, handleMeta(metaMatch[1], metaMatch[2]), 0);

    const streamMatch = routePath.match(/^\/stream\/(\w+)\/([^/]+?)(?:\.json)?$/);
    if (streamMatch) {
        try {
            const result = await handleStream(streamMatch[1], streamMatch[2], rdApiKey);
            sendJSON(res, result, 0);
        } catch (e) {
            log("ERROR", `Stream handler error: ${e.message}`);
            sendJSON(res, { streams: [] }, 0);
        }
        return;
    }

    const subtitlesMatch = routePath.match(/^\/subtitles\/series\/([^/]+?)(?:\.json)?$/);
    if (subtitlesMatch) {
        const id = decodeURIComponent(subtitlesMatch[1]);
        const parts = id.split(":");
        const season = parseInt(parts[1]);
        const episodeNum = parseInt(parts[2]);
        
        const arc = ARCS.find(a => a.season === season);
        if (!arc) return sendJSON(res, { subtitles: [] }, 0);
        
        const matches = findSubtitlesForEpisode(arc.name, episodeNum);
        const subtitles = [];
        
        for (const match of matches) {
            const langNormalized = normalizeLang(match.lang);
            const fileUrl = match.downloadUrl;
            
            // 1. WebVTT format (Universal compatibility)
            const vttUrl = `${BASE_URL}/subtitles/v5/${season}/${episodeNum}/${encodeURIComponent(match.name)}.vtt`;
            subtitles.push({
                id: `op4k_sub_vtt_${season}_${episodeNum}_${match.lang.toLowerCase()}`,
                url: vttUrl,
                lang: langNormalized
            });

            // 2. ASS format (Styling preservation, desktop-optimized)
            subtitles.push({
                id: `op4k_sub_ass_${season}_${episodeNum}_${match.lang.toLowerCase()}`,
                url: fileUrl,
                lang: `${langNormalized} (ASS Styling)`
            });
        }
        
        return sendJSON(res, { subtitles }, 0);
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(PORT, () => {
    log("INFO", `One Pace 4K Addon v5.1.0 running on port ${PORT}`);
    log("INFO", `Internal URL: http://localhost:${PORT}`);
    log("INFO", `Arcs loaded: ${ARCS.length} (${ARCS.reduce((s, a) => s + a.episodes.length, 0)} episodes)`);
    if (ADMIN_TOKEN) log("INFO", "Admin endpoint enabled at /admin/reload");
});

function getConfigPage() {
    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>One Pace 4K — Configure Addon</title>
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800&display=swap" rel="stylesheet">
    <style>
        *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
        body {
            font-family: 'Inter', -apple-system, sans-serif;
            background: #0a0e17; color: #e0e0e0;
            min-height: 100vh; display: flex; align-items: center; justify-content: center; overflow: hidden;
        }
        body::before {
            content: ''; position: fixed; top: 0; left: 0; right: 0; bottom: 0;
            background:
                radial-gradient(ellipse at 20% 50%, rgba(218,165,32,0.08) 0%, transparent 50%),
                radial-gradient(ellipse at 80% 20%, rgba(30,60,120,0.15) 0%, transparent 50%),
                radial-gradient(ellipse at 50% 80%, rgba(180,50,30,0.06) 0%, transparent 50%);
            z-index: 0;
        }
        .container { position: relative; z-index: 1; width: 100%; max-width: 480px; padding: 20px; }
        .card {
            background: rgba(15,20,35,0.85); border: 1px solid rgba(218,165,32,0.15);
            border-radius: 20px; padding: 40px 36px; backdrop-filter: blur(24px);
            box-shadow: 0 25px 60px rgba(0,0,0,0.5), 0 0 80px rgba(218,165,32,0.03);
        }
        .logo-wrap { text-align: center; margin-bottom: 28px; }
        .logo-wrap img { width: 100px; height: 100px; border-radius: 20px; box-shadow: 0 8px 32px rgba(218,165,32,0.2); }
        h1 {
            text-align: center; font-size: 1.6rem; font-weight: 700;
            background: linear-gradient(135deg, #daa520, #f0c040, #daa520);
            -webkit-background-clip: text; -webkit-text-fill-color: transparent; margin-bottom: 6px;
        }
        .subtitle { text-align: center; font-size: 0.85rem; color: #8899aa; margin-bottom: 32px; line-height: 1.5; }
        .badge {
            display: inline-block; background: rgba(218,165,32,0.12); color: #daa520;
            padding: 2px 10px; border-radius: 20px; font-size: 0.7rem; font-weight: 600;
            letter-spacing: 0.5px; border: 1px solid rgba(218,165,32,0.2);
        }
        label { display: block; font-size: 0.8rem; font-weight: 600; color: #a0b0c0; margin-bottom: 8px; }
        input[type="text"] {
            width: 100%; padding: 14px 16px; background: rgba(255,255,255,0.04);
            border: 1px solid rgba(255,255,255,0.1); border-radius: 12px; color: #e8e8e8;
            font-size: 0.95rem; font-family: 'Inter', monospace; transition: all 0.25s ease; outline: none;
        }
        input[type="text"]:focus { border-color: rgba(218,165,32,0.5); box-shadow: 0 0 0 3px rgba(218,165,32,0.08); background: rgba(255,255,255,0.06); }
        input[type="text"]::placeholder { color: #4a5568; }
        
        .help-text { font-size: 0.72rem; color: #667788; margin-top: 8px; line-height: 1.5; transition: all 0.3s ease; }
        .help-text a { color: #daa520; text-decoration: none; }
        .help-text a:hover { text-decoration: underline; }
        .status-checking { color: #daa520 !important; }
        .status-valid { color: #2ecc71 !important; font-weight: 600; }
        .status-invalid { color: #e74c3c !important; font-weight: 600; }
        
        .btn {
            width: 100%; padding: 15px; margin-top: 28px;
            background: linear-gradient(135deg, #b8860b, #daa520); color: #0a0e17; border: none;
            border-radius: 12px; font-size: 1rem; font-weight: 700; cursor: pointer;
            transition: all 0.3s ease; letter-spacing: 0.3px;
        }
        .btn:hover { transform: translateY(-2px); box-shadow: 0 8px 30px rgba(218,165,32,0.3); }
        .btn:active { transform: translateY(0); }
        .btn:disabled { opacity: 0.3; cursor: not-allowed; transform: none; box-shadow: none; }
        
        .info-box {
            margin-top: 24px; padding: 14px 16px;
            background: rgba(218,165,32,0.05); border: 1px solid rgba(218,165,32,0.12); border-radius: 12px;
        }
        .info-box h3 { font-size: 0.75rem; font-weight: 600; color: #daa520; margin-bottom: 8px; text-transform: uppercase; }
        .info-box ul { list-style: none; padding: 0; }
        .info-box li { font-size: 0.78rem; color: #8899aa; padding: 3px 0 3px 16px; position: relative; }
        .info-box li::before { content: '✦'; position: absolute; left: 0; color: #daa520; font-size: 0.6rem; }
        .footer { text-align: center; margin-top: 20px; font-size: 0.7rem; color: #445566; }
        @media (max-width: 500px) { .card { padding: 28px 20px; } h1 { font-size: 1.3rem; } }
    </style>
</head>
<body>
    <div class="container">
        <div class="card">
            <div class="logo-wrap"><img src="${LOGO_URL}" alt="One Pace 4K"></div>
            <h1>One Pace 4K</h1>
            <p class="subtitle">
                <span class="badge">2160p · AI UPSCALED</span><br><br>
                Configure your Real-Debrid API key to stream 4K upscaled One Pace episodes directly in Stremio.
            </p>
            <label for="rdKey">Real-Debrid API Key</label>
            <input type="text" id="rdKey" placeholder="Paste your Real-Debrid API key here..." autocomplete="off" spellcheck="false">
            <p id="feedback" class="help-text">Get your API key from <a href="https://real-debrid.com/apitoken" target="_blank">real-debrid.com/apitoken</a></p>
            <button id="installBtn" class="btn" onclick="install()" disabled>Install to Stremio</button>
            <div class="info-box">
                <h3>What's Included</h3>
                <ul>
                    <li>AI upscaled to 4K (2160p) from Blu-ray source</li>
                    <li>English subtitles included</li>
                    <li>Streams via your Real-Debrid account</li>
                    <li>More arcs added regularly</li>
                </ul>
            </div>
        </div>
        <p class="footer">One Pace 4K Addon v5.0.0</p>
    </div>
    <script>
        let debounceTimer;
        const input = document.getElementById('rdKey');
        const feedback = document.getElementById('feedback');
        const installBtn = document.getElementById('installBtn');

        input.addEventListener('input', () => {
            clearTimeout(debounceTimer);
            const key = input.value.trim();
            if (!key) {
                feedback.innerHTML = 'Get your API key from <a href="https://real-debrid.com/apitoken" target="_blank">real-debrid.com/apitoken</a>';
                feedback.className = 'help-text';
                installBtn.disabled = true;
                return;
            }

            feedback.innerHTML = 'Verifying API key...';
            feedback.className = 'help-text status-checking';

            debounceTimer = setTimeout(async () => {
                try {
                    const res = await fetch('/verify-key?key=' + encodeURIComponent(key));
                    const data = await res.json();
                    if (data.valid) {
                        feedback.innerHTML = 'Valid key! (User: ' + data.username + ')';
                        feedback.className = 'help-text status-valid';
                        installBtn.disabled = false;
                    } else {
                        feedback.innerHTML = 'Invalid or expired Real-Debrid API key';
                        feedback.className = 'help-text status-invalid';
                        installBtn.disabled = true;
                    }
                } catch (e) {
                    feedback.innerHTML = 'Could not verify key. Network issue, but you can still install.';
                    feedback.className = 'help-text status-checking';
                    installBtn.disabled = false;
                }
            }, 600);
        });

        function install() {
            const key = input.value.trim();
            if (!key) { alert('Please enter your Real-Debrid API key.'); return; }
            const addonUrl = '${BASE_URL}/' + encodeURIComponent(key) + '/v5/manifest.json';
            window.location.href = 'stremio://' + addonUrl.replace(/^https?:\\/\\//, '');
        }
        input.addEventListener('keydown', function(e) { if (e.key === 'Enter' && !installBtn.disabled) install(); });
    </script>
</body>
</html>`;
}
