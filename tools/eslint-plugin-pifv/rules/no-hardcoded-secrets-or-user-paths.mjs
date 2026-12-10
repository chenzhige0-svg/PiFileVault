import { formatPromptError, repoRelativePath } from "./utils.mjs";

const EXEMPT_FILES = new Set([
  "extensions/pi-file-tools/src/guard.ts",
  "extensions/pi-file-tools/src/guard-policy.ts",
  "extensions/pi-file-tools/guard.ts",
  "packages/fs-guard/src/paths.ts",
  "extensions/pi-file-tools/test/guard.test.ts",
  "packages/fs-guard/test/guard.test.ts",
  "packages/shared/test/skills.test.ts",
  "packages/shared/test/security.test.ts",
  "packages/watcher/test/l2-adapters.test.ts",
]);

const SECRET_PATTERNS = [
  { label: "OpenAI-style API key", pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { label: "Anthropic API key", pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/ },
  { label: "GitHub token", pattern: /\bghp_[A-Za-z0-9]{20,}\b/ },
  { label: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
  { label: "AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "Slack token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
];

const USER_PATH_PATTERNS = [
  {
    label: "Windows personal user path (C:\\Users\\...)",
    pattern:
      /[a-z]:[/\\]+users[/\\]+[^/\\]+[/\\]+(?:downloads|desktop|documents|onedrive|appdata|wechat|tencent)/i,
  },
  {
    label: "POSIX personal user path (/Users/... or /home/...)",
    pattern: /(?:^|[\s"'`])(?:\/Users\/|\/home\/)[^/\s"'`]+\/(?:Downloads|Desktop|Documents)/,
  },
  {
    label: "Env personal folder literal",
    pattern: /(?:\$HOME|%USERPROFILE%|\$env:USERPROFILE)[/\\]+(?:Downloads|Desktop)/i,
  },
  {
    label: "Real WeChat/Tencent cache directory path literal",
    pattern:
      /(?:[/\\](?:WeChat Files|xwechat_files|Tencent Files)(?:[/\\]|$)|(?:WeChat Files|xwechat_files|Tencent Files)[/\\]|AppData[/\\]+(?:Roaming|Local)[/\\]+Tencent)/i,
  },
  {
    label: "Desktop folder literal",
    pattern: /^(?:Desktop)$/i,
  },
  {
    label: "Desktop path segment literal",
    pattern: /[/\\]Desktop(?:[/\\]|$)/,
  },
];

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow hardcoded API keys and personal user directory literals outside security guards/tests",
    },
    schema: [],
  },
  create(context) {
    const relPath = repoRelativePath(context);
    if (!relPath || EXEMPT_FILES.has(relPath)) return {};

    function inspectText(node, value) {
      if (!value) return;
      for (const { label, pattern } of SECRET_PATTERNS) {
        if (pattern.test(value)) {
          context.report({
            node,
            message: formatPromptError({
              ruleId: "PIFV-SECRET",
              summary: `检测到疑似硬编码凭据 (${label})`,
              why: "仓库代码、配置与测试中严禁硬编码真实 API Key 或 Token；所有凭据必须从环境变量或 pi 认证存储继承。",
              fix: "1. 删除硬编码密钥字面量；2. 改为读取 process.env 或使用脱敏占位符/mock；3. 若为安全扫描测试，请在测试夹具构造方式中避免真实前缀或登记为安全测试。",
              ref: "packages/shared/src/skills.ts",
            }),
          });
          return;
        }
      }

      for (const { label, pattern } of USER_PATH_PATTERNS) {
        if (pattern.test(value)) {
          context.report({
            node,
            message: formatPromptError({
              ruleId: "PIFV-USER-PATH",
              summary: `检测到疑似生产用户目录字面量 (${label})`,
              why: "PiFileVault 默认运行在 D:\\PiFileVault 沙盒，源码与测试禁止硬编码真实用户 Downloads、Desktop 或微信/QQ 真实缓存目录。",
              fix: "1. 业务与测试统一改用 D:\\PiFileVault 沙盒、os.tmpdir() 临时目录或配置注入的 source.root；2. 不得把真实个人目录写死在源码中。",
              ref: "packages/fs-guard/src/paths.ts",
            }),
          });
          return;
        }
      }
    }

    return {
      Literal(node) {
        if (typeof node.value === "string") {
          inspectText(node, node.value);
        }
      },
      TemplateElement(node) {
        inspectText(node, node.value?.cooked ?? node.value?.raw ?? "");
      },
    };
  },
};
