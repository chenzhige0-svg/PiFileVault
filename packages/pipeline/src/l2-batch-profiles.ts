import {
  DATE_BUCKET,
  HOT_BUCKET,
  docx,
  fill,
  pdf,
  text,
  xlsx,
  type L2BatchFixtureSpec,
  type L2BatchProfile,
} from "./l2-batch-fixture-shared.js";
import { mediaDownloaderSpecs, readestSpecs, screenshotSpecs } from "./l2-batch-profiles-apps.js";
import { cacheStoreSpecs, cloudDriveSpecs } from "./l2-batch-profiles-data.js";

export type { L2BatchEntryClass, L2BatchFixtureSpec, L2BatchProfile } from "./l2-batch-fixture-shared.js";
export { L2_BATCH_PROFILES } from "./l2-batch-fixture-shared.js";
function wechatSpecs(scale: number): L2BatchFixtureSpec[] {
  const root = "wxid_fixture";
  const assets = `${root}/msg/file/${DATE_BUCKET}`;
  const specs: L2BatchFixtureSpec[] = [
    {
      relativePath: `${assets}/report-000.pdf`,
      content: pdf(0, "季度报告"),
      ageDays: 45,
      expected: "asset",
    },
    {
      relativePath: `${assets}/report-000.pdf.json`,
      content: JSON.stringify({
        source: "report-000.pdf",
        title: "季度报告",
        createdAt: "2025-08-12T09:00:00Z",
      }),
      ageDays: 45,
      expected: "asset",
    },
    {
      relativePath: `${assets}/project-alpha/plan-001.docx`,
      content: docx(1, "项目计划"),
      ageDays: 60,
      expected: "asset",
    },
    {
      relativePath: `${assets}/project-alpha/subdocs/table-002.xlsx`,
      content: xlsx(2, "预算表"),
      ageDays: 90,
      expected: "asset",
    },
    {
      relativePath: `${root}/msg/file/${HOT_BUCKET}/未命名-003.pdf`,
      content: pdf(3, "未命名"),
      ageDays: 2,
      expected: "asset",
    },
    {
      relativePath: `${root}/msg/attach/${DATE_BUCKET}/attach-000.dat`,
      content: "encrypted attach fixture\n",
      ageDays: 60,
      expected: "cache",
    },
    {
      relativePath: `${root}/msg/video/${DATE_BUCKET}/clip-000.mp4`,
      content: "ftypisom fixture video\n",
      ageDays: 60,
      expected: "cache",
    },
    {
      relativePath: `${root}/msg/image/${DATE_BUCKET}/enc-000.dat`,
      content: "encrypted image fixture\n",
      ageDays: 60,
      expected: "cache",
    },
    {
      relativePath: `${root}/msg/head_imgs/head-000.jpg`,
      content: "avatar fixture\n",
      ageDays: 60,
      expected: "cache",
    },
    {
      relativePath: `${root}/db_storage/message_0.db`,
      content: "SQLite fixture; never archive\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: `${root}/all_users/config/global.ini`,
      content: "[account]\nuser=fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: `${root}/login/account.mmkv`,
      content: "mmkv fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: `${root}/sqlite/msg.db`,
      content: "sqlite fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: `${root}/migrate/legacy.kvdb`,
      content: "kvdb fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: `${root}/apm_record/trace.crc`,
      content: "crc fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: `${root}/business/license.material`,
      content: "material fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: `${root}/config/account.ini`,
      content: "[session]\ntoken=fixture\n",
      ageDays: 300,
      expected: "protected",
    },
  ];
  return fill(specs, scale, (index) => {
    const bucket = index % 2 === 0 ? DATE_BUCKET : HOT_BUCKET;
    if (index % 11 === 0) {
      return {
        relativePath: `${root}/apm_record/segment-${index}.kvdb`,
        content: `kvdb segment ${index}\n`,
        ageDays: 30,
        expected: "protected",
      };
    }
    if (index % 5 === 0) {
      return {
        relativePath: `${root}/msg/video/${bucket}/clip-${index}.mp4`,
        content: `ftypisom cache clip ${index}\n`,
        ageDays: index % 3 === 0 ? 3 : 120,
        expected: "cache",
      };
    }
    if (index % 3 === 0) {
      return {
        relativePath: `${assets}/project-alpha/subdocs/report-${index}.pdf`,
        content: pdf(index, `附件 ${index}`),
        ageDays: 40 + (index % 90),
        expected: "asset",
      };
    }
    return {
      relativePath: `${assets}/project-alpha/notes/note-${index}.md`,
      content: text(index, "会议记录"),
      ageDays: 10 + (index % 80),
      expected: "asset",
    };
  });
}

function wpsSpecs(scale: number): L2BatchFixtureSpec[] {
  const specs: L2BatchFixtureSpec[] = [
    {
      relativePath: `office6/backup/${DATE_BUCKET}/合同-001.docx`,
      content: docx(1, "采购合同"),
      ageDays: 40,
      expected: "asset",
    },
    {
      relativePath: `WPS Cloud Files/团队空间/报告-002.xlsx`,
      content: xlsx(2, "月度报告"),
      ageDays: 20,
      expected: "asset",
    },
    {
      relativePath: `KingsoftData/文档/用户手册-003.pdf`,
      content: pdf(3, "用户手册"),
      ageDays: 80,
      expected: "asset",
    },
    {
      relativePath: `office6/backup/${HOT_BUCKET}/未命名-004.wps`,
      content: "wps low-information fixture\n",
      ageDays: 1,
      expected: "asset",
    },
    {
      relativePath: `offlinelog/wps-000.klog`,
      content: "offline log fixture\n",
      ageDays: 60,
      expected: "cache",
    },
    {
      relativePath: `personalofflinecache/cache-000.bin`,
      content: "offline cache fixture\n",
      ageDays: 60,
      expected: "cache",
    },
    {
      relativePath: `wpsphoto+/photo-000.jpg`,
      content: "photo cache fixture\n",
      ageDays: 60,
      expected: "cache",
    },
    {
      relativePath: `logs/wps-000.log`,
      content: "log fixture\n",
      ageDays: 60,
      expected: "cache",
    },
    {
      relativePath: `cache/data-000.info`,
      content: "info cache fixture\n",
      ageDays: 60,
      expected: "cache",
    },
    {
      relativePath: `kaccountsdk/account.db`,
      content: "account db fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: `kdynsdk/config.ini`,
      content: "[sdk]\nmode=fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: `nse/session.dat`,
      content: "session fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: `config/settings.ini`,
      content: "[wps]\nfixture=1\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: `userdata/profile.sqlite`,
      content: "userdata fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: `office6/backup/${DATE_BUCKET}/draft.lock`,
      content: "lock fixture\n",
      ageDays: 1,
      expected: "protected",
    },
  ];
  return fill(specs, scale, (index) => {
    if (index % 9 === 0) {
      return {
        relativePath: `userdata/cache-${index}.db`,
        content: `userdata db ${index}\n`,
        ageDays: 200,
        expected: "protected",
      };
    }
    if (index % 4 === 0) {
      return {
        relativePath: `offlinelog/segment-${index}.klogz`,
        content: `klogz ${index}\n`,
        ageDays: 30 + (index % 120),
        expected: "cache",
      };
    }
    if (index % 3 === 0) {
      return {
        relativePath: `KingsoftData/文档/资料-${index}.ofd`,
        content: `ofd fixture ${index}\n`,
        ageDays: 15 + (index % 100),
        expected: "asset",
      };
    }
    return {
      relativePath: `WPS Cloud Files/团队空间/方案-${index}.pptx`,
      content: `pptx fixture ${index}\n`,
      ageDays: 5 + (index % 70),
      expected: "asset",
    };
  });
}

export function buildL2BatchFixtureSpecs(profile: L2BatchProfile, scale: number): L2BatchFixtureSpec[] {
  const target = Math.max(1, Math.min(2000, Math.trunc(scale)));
  switch (profile) {
    case "wechat":
      return wechatSpecs(target);
    case "wps":
      return wpsSpecs(target);
    case "readest":
      return readestSpecs(target);
    case "screenshots":
      return screenshotSpecs(target);
    case "media-downloader":
      return mediaDownloaderSpecs(target);
    case "cache-store":
      return cacheStoreSpecs(target);
    case "cloud-drive":
      return cloudDriveSpecs(target);
  }
}
