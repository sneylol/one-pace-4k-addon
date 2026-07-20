const fs = require("fs");
const path = require("path");
const axios = require("axios");

// ============================================================
// One Pace 4K — CLI Add Arc Tool
// ============================================================

const args = {};
let waitFlag = false;
process.argv.slice(2).forEach(arg => {
    if (arg === "--wait") {
        waitFlag = true;
        return;
    }
    const match = arg.match(/^--(\w+)=(.+)$/);
    if (match) {
        args[match[1]] = match[2];
    }
});

const hash = args.hash;
const season = parseInt(args.season);
const name = args.name;
const key = args.key;

if (!hash || !season || !name || !key) {
    console.log(`
Usage:
  node add-arc.js --hash=<TORRENT_HASH> --season=<SEASON_NUM> --name="<ARC_NAME>" --key=<RD_API_KEY> [--wait]

Options:
  --wait    Poll Real-Debrid until the torrent is fully cached before generating metadata.

Example:
  node add-arc.js --hash=eaea089c6c02ae22efb21b56ca5467139117f2ab --season=2 --name="Water Seven" --key=YOUR_RD_KEY --wait
`);
    process.exit(1);
}

async function run() {
    try {
        console.log(`🚀 Adding Arc: "${name}" (Season ${season}) from hash: ${hash}`);

        const hashLower = hash.toLowerCase().trim();

        // 1. Check if the torrent already exists in the user's history (avoid creating duplicates)
        console.log("  Checking existing torrents...");
        const torrentsRes = await axios.get(
            "https://api.real-debrid.com/rest/1.0/torrents?limit=100",
            { headers: { Authorization: `Bearer ${key}` }, timeout: 15000 }
        );

        let existingTorrent = torrentsRes.data.find(t => t.hash && t.hash.toLowerCase() === hashLower);
        let torrentId;

        if (existingTorrent) {
            torrentId = existingTorrent.id;
            console.log(`  Found existing torrent: ${torrentId} (status: ${existingTorrent.status})`);
        } else {
            // Add the magnet only if it doesn't already exist
            console.log("  Torrent not found in history. Adding magnet...");
            const magnetLink = `magnet:?xt=urn:btih:${hash}`;
            const addRes = await axios.post(
                "https://api.real-debrid.com/rest/1.0/torrents/addMagnet",
                `magnet=${encodeURIComponent(magnetLink)}`,
                {
                    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded" },
                    timeout: 15000
                }
            );
            torrentId = addRes.data.id;
            console.log(`  Magnet added. RD ID: ${torrentId}`);
        }

        // 2. Fetch torrent details
        let tInfo = await axios.get(
            `https://api.real-debrid.com/rest/1.0/torrents/info/${torrentId}`,
            { headers: { Authorization: `Bearer ${key}` }, timeout: 15000 }
        );

        // 3. Select files if needed
        if (tInfo.data.status === "waiting_files_selection") {
            console.log("  Selecting all files...");
            await axios.post(
                `https://api.real-debrid.com/rest/1.0/torrents/selectFiles/${torrentId}`,
                "files=all",
                {
                    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded" },
                    timeout: 15000
                }
            );

            // Re-fetch after selection
            tInfo = await axios.get(
                `https://api.real-debrid.com/rest/1.0/torrents/info/${torrentId}`,
                { headers: { Authorization: `Bearer ${key}` }, timeout: 15000 }
            );
        }

        // 4. Wait for caching if --wait flag is set
        if (waitFlag && tInfo.data.status !== "downloaded") {
            console.log(`  Torrent status: ${tInfo.data.status}. Waiting for Real-Debrid to finish caching...`);
            while (tInfo.data.status !== "downloaded") {
                const progress = tInfo.data.progress || 0;
                process.stdout.write(`\r  Caching: ${progress}% (status: ${tInfo.data.status})...    `);
                await new Promise(r => setTimeout(r, 60000)); // Poll every 60 seconds
                tInfo = await axios.get(
                    `https://api.real-debrid.com/rest/1.0/torrents/info/${torrentId}`,
                    { headers: { Authorization: `Bearer ${key}` }, timeout: 15000 }
                );
            }
            console.log(`\n  Caching complete!`);
        } else if (tInfo.data.status !== "downloaded") {
            console.log(`  Warning: Torrent status is "${tInfo.data.status}". Use --wait to wait for caching.`);
        }

        const files = tInfo.data.files;
        if (!files || files.length === 0) {
            console.error("❌ No files found in torrent!");
            process.exit(1);
        }

        // 4. Build fileIdx mapping
        // Real-Debrid's `links` array only contains selected files, ordered by file ID.
        // So we need to map: selected files sorted by ID → their position in the links array.
        const selectedFiles = files
            .filter(f => f.selected === 1)
            .sort((a, b) => a.id - b.id);

        // Only keep video files, but track their position in the full selected-files list
        const VIDEO_EXTS = [".mp4", ".mkv", ".avi", ".webm"];
        const videoFiles = [];
        selectedFiles.forEach((file, linksIndex) => {
            const ext = path.extname(file.path).toLowerCase();
            if (VIDEO_EXTS.includes(ext)) {
                videoFiles.push({ ...file, linksIndex });
            }
        });

        if (videoFiles.length === 0) {
            console.error("❌ No video files found in torrent!");
            process.exit(1);
        }

        console.log(`  Found ${videoFiles.length} video files out of ${files.length} total. Parsing...`);

        // 5. Parse each video file into an episode
        const episodes = [];
        const arcNameEscaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

        videoFiles.forEach(file => {
            const filename = path.basename(file.path);

            // --- Episode number extraction (generic, works for any arc name) ---
            // Try: "[ArcName] 01" or "ArcName 01" pattern
            const epRegex = new RegExp(`${arcNameEscaped}\\s+(\\d+)`, "i");
            let epMatch = filename.match(epRegex);

            // Fallback: look for a standalone number before [2160p] or [bracket]
            if (!epMatch) epMatch = filename.match(/\s(\d{2,3})\s*\[/);
            // Fallback: any leading number group
            if (!epMatch) epMatch = filename.match(/(\d{2,3})/);

            let num = epMatch ? parseInt(epMatch[1]) : (episodes.length + 1);

            // --- Chapter extraction ---
            // One Pace filenames look like: [One Pace][375-376] Enies Lobby 01 [2160p]...
            // We want the chapter bracket, which is the SECOND bracket group (first is [One Pace])
            const allBrackets = [...filename.matchAll(/\[([^\]]+)\]/g)].map(m => m[1]);
            let chapters = "N/A";
            for (const bracket of allBrackets) {
                // Match chapter patterns like "375-376" or "430" (pure numbers, possibly with dash)
                if (/^\d+(-\d+)?$/.test(bracket)) {
                    chapters = bracket;
                    break;
                }
            }

            // --- File size ---
            const sizeGB = (file.bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";

            // --- Title ---
            const cleanTitle = `${name} ${String(num).padStart(2, "0")}`;

            episodes.push({
                num,
                title: cleanTitle,
                chapters,
                fileIdx: file.linksIndex, // Correct position in the RD links array
                size: sizeGB,
                duration: null, // Will be fetched dynamically by the addon's background crawler
                overview: `${name} episode ${num}. Manga chapters: ${chapters}. AI upscaled to 4K from Blu-ray source with English subtitles.`
            });

            console.log(`    Ep ${String(num).padStart(2, "0")} | Ch. ${chapters} | ${sizeGB} | fileIdx=${file.linksIndex}`);
        });

        // Sort episodes by number
        episodes.sort((a, b) => a.num - b.num);

        // 6. Build the arc object
        const newArcObj = {
            season,
            name,
            infoHash: hashLower,
            episodes
        };

        // 7. Read existing metadata.json and merge
        const metaPath = path.join(__dirname, "metadata.json");
        let currentMeta = [];
        if (fs.existsSync(metaPath)) {
            try {
                currentMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
            } catch (e) {
                console.error("  Warning: Failed to parse existing metadata.json, creating new.");
            }
        }

        // Replace if this season already exists, otherwise append
        currentMeta = currentMeta.filter(a => a.season !== season);
        currentMeta.push(newArcObj);
        currentMeta.sort((a, b) => a.season - b.season);

        fs.writeFileSync(metaPath, JSON.stringify(currentMeta, null, 2), "utf8");
        console.log(`\n✅ Success! Added "${name}" (Season ${season}) with ${episodes.length} episodes to metadata.json.`);
        console.log(`   The addon will pick up the new arc automatically (no restart needed).`);

    } catch (e) {
        console.error("❌ Process failed:", e.response?.data || e.message);
    }
}

run();
