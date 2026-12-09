const SECRET_PATTERNS: Array<{ code: string; regex: RegExp; message: string }> = [
  {
    code: "hardcoded-private-key",
    regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    message: "private key material must not be stored in a skill",
  },
  {
    code: "hardcoded-api-key",
    regex: /\bsk-[A-Za-z0-9_-]{20,}\b/,
    message: "looks like a hardcoded API key (sk-...)",
  },
  {
    code: "hardcoded-github-token",
    regex: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
    message: "looks like a hardcoded GitHub token",
  },
  {
    code: "hardcoded-aws-key",
    regex: /\bAKIA[0-9A-Z]{16}\b/,
    message: "looks like a hardcoded AWS access key",
  },
  {
    code: "hardcoded-slack-token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
    message: "looks like a hardcoded Slack token",
  },
  {
    code: "hardcoded-google-key",
    regex: /\bAIza[0-9A-Za-z_-]{20,}\b/,
    message: "looks like a hardcoded Google API key",
  },
];

const SECRET_ASSIGNMENT =
  /\b(?:api[_-]?key|apikey|secret|client[_-]?secret|access[_-]?token|auth[_-]?token|password|passwd)\b\s*[:=]\s*["'`]([^"'`\s]{8,})["'`]/gi;

const PLACEHOLDER_SECRET =
  /^(?:<|\$\{|env\.|process\.env|os\.environ|your|example|sample|placeholder|changeme|change-me|xxx|test|dummy|redacted|none|null|undefined)/i;

const DESTRUCTIVE_PATTERNS: Array<{ code: string; regex: RegExp; message: string }> = [
  {
    code: "raw-delete",
    regex:
      /\b(?:rm\s+(?:-[^\s]+\s+)*[^\s]|del(?:\s+\/[a-z])?\s+[^\s]|erase\s+[^\s]|rd\s+\/s|rmdir\s+\/s|Remove-Item\b|Clear-Content\b|shutil\.rmtree\b|os\.remove\b|os\.unlink\b|fs\.(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\b|rimraf\b|format\s+[a-z]:)/i,
    message: "raw deletion bypasses fs-guard; use undo_tx / pifv undo and let fs-guard move copies to _Trash",
  },
  {
    code: "raw-file-mutation",
    regex:
      /(?:^|[;&|]\s*)(?:mv|cp|move|copy|xcopy|robocopy)\s+|\b(?:Move-Item|Copy-Item|Rename-Item)\b|\bfs\.(?:rename|renameSync|copyFile|copyFileSync)\b|\bshutil\.(?:move|copy|copy2|copyfile)\b/im,
    message: "direct move/copy bypasses fs-guard; use plan_batch/apply_plan or the pifv CLI",
  },
];

export interface SkillIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  file?: string;
  line?: number;
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let cursor = 0; cursor < index && cursor < text.length; cursor += 1) {
    if (text.charCodeAt(cursor) === 10) line += 1;
  }
  return line;
}

export function fencedCode(text: string): string {
  const blocks: string[] = [];
  const regex = /```[^\n]*\n([\s\S]*?)```/g;
  for (let match = regex.exec(text); match; match = regex.exec(text)) {
    blocks.push(match[1] ?? "");
  }
  return blocks.join("\n");
}

export function scanSecrets(text: string, file: string, issues: SkillIssue[]): void {
  for (const pattern of SECRET_PATTERNS) {
    const match = pattern.regex.exec(text);
    if (match) {
      issues.push({
        severity: "error",
        code: pattern.code,
        message: pattern.message,
        file,
        line: lineAt(text, match.index),
      });
    }
  }
  SECRET_ASSIGNMENT.lastIndex = 0;
  for (let match = SECRET_ASSIGNMENT.exec(text); match; match = SECRET_ASSIGNMENT.exec(text)) {
    const value = match[1] ?? "";
    if (PLACEHOLDER_SECRET.test(value)) continue;
    issues.push({
      severity: "error",
      code: "hardcoded-credential",
      message: "credential-like assignment with a literal value; read secrets from the environment instead",
      file,
      line: lineAt(text, match.index),
    });
  }
}

/** Keeps line numbers but drops comment-only lines before command scanning. */
function stripCommentLines(text: string): string {
  return text
    .split("\n")
    .map((line) => (/^\s*(?:#|\/\/|;|--|rem\s)/i.test(line) ? "" : line))
    .join("\n");
}

export function scanMutations(text: string, file: string, issues: SkillIssue[]): void {
  const code = stripCommentLines(text);
  for (const pattern of DESTRUCTIVE_PATTERNS) {
    const match = pattern.regex.exec(code);
    if (match) {
      issues.push({
        severity: "error",
        code: pattern.code,
        message: pattern.message,
        file,
        line: lineAt(code, match.index),
      });
    }
  }
}

export function auditReusableText(text: string, file: string, markdown = false): void {
  const issues: SkillIssue[] = [];
  scanSecrets(text, file, issues);
  scanMutations(markdown ? fencedCode(text) : text, file, issues);
  if (issues.length) throw new Error(issues.map((issue) => `${issue.code}: ${issue.message}`).join("\n"));
}
