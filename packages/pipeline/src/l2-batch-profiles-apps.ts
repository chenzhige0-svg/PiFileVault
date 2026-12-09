import { bookKey, fill, meta, type L2BatchFixtureSpec } from "./l2-batch-fixture-shared.js";

export function readestSpecs(scale: number): L2BatchFixtureSpec[] {
  const specs: L2BatchFixtureSpec[] = [];
  const key = bookKey(0);
  specs.push(
    {
      relativePath: `Readest/Books/${key}/Deep Work.epub`,
      content: "PK\u0003\u0004 fixture epub\n",
      ageDays: 30,
      expected: "asset",
    },
    {
      relativePath: `Readest/Books/${key}/book.json`,
      content: meta("Deep Work", "Cal Newport", "2016-01-05", { progress: 0.42 }),
      ageDays: 30,
      expected: "cache",
    },
    {
      relativePath: `Readest/Books/${key}/cover.jpg`,
      content: "cover fixture\n",
      ageDays: 30,
      expected: "cache",
    },
    {
      relativePath: `Readest/Books/${key}/cover-thumbnails/thumb-0.png`,
      content: "thumbnail fixture\n",
      ageDays: 30,
      expected: "cache",
    },
    {
      relativePath: `Readest/Books/${key}/page-thumbnails/page-0.png`,
      content: "page thumbnail fixture\n",
      ageDays: 30,
      expected: "cache",
    },
    {
      relativePath: `Readest/Books/${key}/notes.epub.bak`,
      content: "backup fixture\n",
      ageDays: 30,
      expected: "cache",
    },
    {
      relativePath: `Readest/EBWebView/Default/Local Storage/leveldb/000001.ldb`,
      content: "webview fixture\n",
      ageDays: 30,
      expected: "protected",
    },
    {
      relativePath: `Readest/Books/${key}/library.db`,
      content: "sqlite fixture\n",
      ageDays: 30,
      expected: "protected",
    },
    {
      relativePath: `Readest/Books/${key}/device.pem`,
      content: "-----BEGIN PRIVATE KEY-----\nfixture\n",
      ageDays: 30,
      expected: "protected",
    },
    {
      relativePath: `Readest/Books/${key}/.persisted-scope`,
      content: "scope fixture\n",
      ageDays: 30,
      expected: "protected",
    },
    {
      relativePath: `Readest/logs/readest.log`,
      content: "log fixture\n",
      ageDays: 10,
      expected: "cache",
    },
    {
      relativePath: `Readest/localsend/received.json`,
      content: "{}",
      ageDays: 10,
      expected: "cache",
    },
  );
  return fill(specs, scale, (index) => {
    const hash = bookKey(index + 1);
    if (index % 13 === 0) {
      return {
        relativePath: `Readest/EBWebView/Default/Code Cache/js/${index}.ldb`,
        content: `webview cache ${index}\n`,
        ageDays: 20,
        expected: "protected",
      };
    }
    return {
      relativePath: `Readest/Books/${hash}/Book ${index + 1}.epub`,
      content: `PK\u0003\u0004 fixture ebook ${index}\n`,
      ageDays: 5 + (index % 120),
      expected: "asset",
    };
  });
}

export function screenshotSpecs(scale: number): L2BatchFixtureSpec[] {
  const specs: L2BatchFixtureSpec[] = [
    {
      relativePath: "Screenshots/Screenshot 2026-08-12 101010.png",
      content: "\u0089PNG fixture screenshot\n",
      ageDays: 1,
      expected: "asset",
    },
    {
      relativePath: "Screen Recordings/20260812_101010.mp4",
      content: "ftypisom fixture recording\n",
      ageDays: 2,
      expected: "asset",
    },
    {
      relativePath: "Captures/capture-001.png",
      content: "\u0089PNG fixture capture\n",
      ageDays: 3,
      expected: "asset",
    },
    {
      relativePath: "Screenshots/Thumbs.db",
      content: "thumbnail database fixture\n",
      ageDays: 30,
      expected: "protected",
    },
    {
      relativePath: "Screen Recordings/desktop.ini",
      content: "[.ShellClassInfo]\nIconResource=fixture\n",
      ageDays: 30,
      expected: "protected",
    },
    {
      relativePath: "Screenshots/Cache/thumb-001.png",
      content: "cache fixture\n",
      ageDays: 30,
      expected: "protected",
    },
  ];
  return fill(specs, scale, (index) => {
    if (index % 17 === 0) {
      return {
        relativePath: `Screenshots/Thumbs.db.${index}.tmp`,
        content: "temp fixture\n",
        ageDays: 1,
        expected: "protected",
      };
    }
    const folder = index % 3 === 0 ? "Screenshots" : index % 3 === 1 ? "Screen Recordings" : "Captures";
    const extension = folder === "Screen Recordings" ? "mp4" : "png";
    return {
      relativePath: `${folder}/20260812_10${String(index % 60).padStart(2, "0")}${String(index % 60).padStart(2, "0")}_${index}.${extension}`,
      content: extension === "mp4" ? `ftypisom recording ${index}\n` : `\u0089PNG screenshot ${index}\n`,
      ageDays: 1 + (index % 40),
      expected: "asset",
    };
  });
}

export function mediaDownloaderSpecs(scale: number): L2BatchFixtureSpec[] {
  const specs: L2BatchFixtureSpec[] = [
    {
      relativePath: "youtube/Tech Channel/demo-001.mp4",
      content: "ftypisom fixture video\n",
      ageDays: 45,
      expected: "asset",
    },
    {
      relativePath: "youtube/Tech Channel/demo-001.info.json",
      content: JSON.stringify({ title: "Demo video", uploader: "Tech Channel", upload_date: "20250812" }),
      ageDays: 45,
      expected: "asset",
    },
    {
      relativePath: "youtube/Tech Channel/demo-001.zh.srt",
      content: "1\n00:00:00,000 --> 00:00:02,000\n示例字幕\n",
      ageDays: 45,
      expected: "asset",
    },
    {
      relativePath: "bilibili/番剧/第01话.mp4",
      content: "ftypisom fixture bilibili\n",
      ageDays: 10,
      expected: "asset",
    },
    {
      relativePath: "douyin/用户A/短视频.mp4",
      content: "ftypisom fixture douyin\n",
      ageDays: 2,
      expected: "asset",
    },
    {
      relativePath: "xiaohongshu/笔记/clip.mp4",
      content: "ftypisom fixture xhs\n",
      ageDays: 5,
      expected: "asset",
    },
    {
      relativePath: "cookies/cookies.txt",
      content: "fixture cookie jar\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: "config/yt-dlp.conf",
      content: "--output fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: "scripts/post.cmd",
      content: "echo fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: "youtube/Tech Channel/demo-002.mp4.part",
      content: "partial fixture\n",
      ageDays: 1,
      expected: "protected",
    },
    {
      relativePath: ".archive/archive.txt",
      content: "youtube fixture-id\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: ".tmp/scratch.tmp",
      content: "temp fixture\n",
      ageDays: 1,
      expected: "protected",
    },
  ];
  return fill(specs, scale, (index) => {
    if (index % 11 === 0) {
      return {
        relativePath: `youtube/Tech Channel/clip-${index}.ytdl`,
        content: `ytdl state ${index}\n`,
        ageDays: 1,
        expected: "protected",
      };
    }
    if (index % 7 === 0) {
      return {
        relativePath: `weibo/用户B/片段-${index}.mp4`,
        content: `ftypisom weibo ${index}\n`,
        ageDays: 20 + (index % 90),
        expected: "asset",
      };
    }
    return {
      relativePath: `youtube/Tech Channel/library-${index}.mp4`,
      content: `ftypisom library ${index}\n`,
      ageDays: 3 + (index % 120),
      expected: "asset",
    };
  });
}
