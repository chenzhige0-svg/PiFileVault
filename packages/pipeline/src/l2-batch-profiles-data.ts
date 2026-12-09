import { docx, fill, pdf, xlsx, type L2BatchFixtureSpec } from "./l2-batch-fixture-shared.js";

export function cacheStoreSpecs(scale: number): L2BatchFixtureSpec[] {
  const specs: L2BatchFixtureSpec[] = [
    {
      relativePath: "Google/Chrome/User Data/Default/Cache/Cache_Data/data_000",
      content: "chrome cache fixture\n",
      ageDays: 60,
      expected: "cache",
    },
    {
      relativePath: "Quark/User Data/Default/Cache/data_000",
      content: "quark cache fixture\n",
      ageDays: 60,
      expected: "cache",
    },
    {
      relativePath: "com.bilingify.readest/EBWebView/Default/Cache/data_000",
      content: "readest webview cache fixture\n",
      ageDays: 60,
      expected: "cache",
    },
    {
      relativePath: "com.bilingify.readest/cover-thumbnails/thumb-000.png",
      content: "readest cover cache fixture\n",
      ageDays: 60,
      expected: "cache",
    },
    {
      relativePath: "com.bilingify.readest/page-thumbnails/page-000.png",
      content: "readest page cache fixture\n",
      ageDays: 60,
      expected: "cache",
    },
    {
      relativePath: "Microsoft/Edge/User Data/Default/Code Cache/js/000000",
      content: "edge code cache fixture\n",
      ageDays: 60,
      expected: "cache",
    },
    {
      relativePath: "Quark/User Data/Default/History.db",
      content: "history db fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: "Quark/User Data/Default/preferences.ini",
      content: "[profile]\nfixture=1\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: "com.bilingify.readest/state.mmkv",
      content: "mmkv fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: "com.bilingify.readest/session.kvdb",
      content: "kvdb fixture\n",
      ageDays: 300,
      expected: "protected",
    },
  ];
  return fill(specs, scale, (index) => {
    if (index % 12 === 0) {
      return {
        relativePath: `Quark/User Data/Default/Login Data.${index}.sqlite`,
        content: `sqlite cache-store ${index}\n`,
        ageDays: 300,
        expected: "protected",
      };
    }
    const roots = [
      "Google/Chrome/User Data/Default/Cache/Cache_Data",
      "Quark/User Data/Default/Cache",
      "com.bilingify.readest/EBWebView/Default/Cache",
      "Microsoft/Edge/User Data/Default/Code Cache",
    ];
    return {
      relativePath: `${roots[index % roots.length]}/entry_${index}`,
      content: `cache entry ${index}\n`,
      ageDays: 5 + (index % 180),
      expected: "cache",
    };
  });
}

export function cloudDriveSpecs(scale: number): L2BatchFixtureSpec[] {
  const specs: L2BatchFixtureSpec[] = [
    {
      relativePath: "OneDrive/文档/合同-001.docx",
      content: docx(1, "服务合同"),
      ageDays: 40,
      expected: "asset",
    },
    {
      relativePath: "OneDrive/2025/项目A/报告-002.pdf",
      content: pdf(2, "项目报告"),
      ageDays: 90,
      expected: "asset",
    },
    {
      relativePath: "OneDrive/图片/photo-003.jpg",
      content: "JPEG fixture photo\n",
      ageDays: 5,
      expected: "asset",
    },
    {
      relativePath: "OneDrive/视频/clip-004.mp4",
      content: "ftypisom fixture clip\n",
      ageDays: 3,
      expected: "asset",
    },
    {
      relativePath: "OneDrive/.849C2A6B4E8F",
      content: "sync marker fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: "OneDrive/Personal Vault.lnk",
      content: "shortcut fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: "OneDrive/文档/快捷方式.lnk",
      content: "shortcut fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: "OneDrive/desktop.ini",
      content: "[.ShellClassInfo]\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: "OneDrive/config/account.db",
      content: "db fixture\n",
      ageDays: 300,
      expected: "protected",
    },
    {
      relativePath: "OneDrive/.tmp/partial.part",
      content: "partial fixture\n",
      ageDays: 1,
      expected: "protected",
    },
  ];
  return fill(specs, scale, (index) => {
    if (index % 15 === 0) {
      return {
        relativePath: `OneDrive/文档/旧快捷方式-${index}.lnk`,
        content: `shortcut ${index}\n`,
        ageDays: 200,
        expected: "protected",
      };
    }
    if (index % 4 === 0) {
      return {
        relativePath: `OneDrive/2025/项目A/附件-${index}.xlsx`,
        content: xlsx(index, `附件 ${index}`),
        ageDays: 30 + (index % 120),
        expected: "asset",
      };
    }
    if (index % 3 === 0) {
      return {
        relativePath: `OneDrive/图片/photo-${index}.jpg`,
        content: `JPEG fixture ${index}\n`,
        ageDays: 2 + (index % 60),
        expected: "asset",
      };
    }
    return {
      relativePath: `OneDrive/文档/资料-${index}.pdf`,
      content: pdf(index, `资料 ${index}`),
      ageDays: 10 + (index % 100),
      expected: "asset",
    };
  });
}
