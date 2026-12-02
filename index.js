/**
 * dsh-pwsh-guard —— 在 tools/pre-execute 阶段拦截危险命令，返回 deny 让模型重写。
 *
 * 背景：DSH 的 pwsh 工具描述里本来就写着两条要求（见 dsh-tool-pwsh/src/index.ts
 * pwshDescription 第 132-133 行）：
 *   1. 删除或移动前，先确认解析后的绝对路径是预期目标，不要对没检查过的计算路径执行；
 *   2. 不要给 `$HOME` 这类自动变量赋值，变量名大小写不敏感，`$home` 是同一个只读变量。
 * 但那是提示词，模型会忽略。一次真实事故里 `$home = 'D:\...'` 赋值静默失败（只读变量，
 * 报非终止错误后脚本继续跑），随后 `Remove-Item $root,$home,$ws -Recurse -Force` 实际
 * 删除了 C:\Users\<user>。
 *
 * 本插件把那两条从"提示"变成"硬校验"：命中就 deny，pipeline 会把 reason 作为错误
 * 结果回给模型，模型重写后再来一遍。不弹窗、不打断人。
 *
 * @module dsh-pwsh-guard
 */

/** Cordis 插件名。 */
export const name = 'pwsh-guard'

/** 依赖的工具注册表服务；`tools/pre-execute` 挂在它上面。 */
export const inject = ['tools']

/**
 * PowerShell 的只读/常量自动变量（大小写不敏感）。
 * 只收真正不能赋值的那些：`$Args`、`$Input`、`$PWD` 等其实可写，收进来会误伤。
 */
const READONLY_VARS = new Set(['HOME', 'HOST', 'PID', 'ERROR'])

/** 执行删除的 cmdlet 与别名。 */
const DELETE_VERBS = /\b(Remove-Item|Remove-ItemProperty|Clear-Content|ri|rm|rd|rmdir|del|erase|Remove-ItemRecurse)\b/i

/** 越界目标的特征：用户主目录及其环境变量写法。 */
const USER_HOME_TARGETS = [
  { re: /%USERPROFILE%/i, label: '%USERPROFILE%' },
  { re: /\$env:USERPROFILE\b/i, label: '$env:USERPROFILE' },
  { re: /\$\{env:USERPROFILE\}/i, label: '${env:USERPROFILE}' },
  { re: /\$HOME\b/i, label: '$HOME' },
  { re: /C:\\+Users\\+/i, label: 'C:\\Users\\' },
  { re: /\bUsers\\+[^\\\s'"]+\\+/i, label: 'Users\\<name>\\' },
]

/**
 * 扫描一条 PowerShell 命令，返回第一条命中的问题描述；没问题返回 undefined。
 *
 * @param {string} command - 工具调用里 `command` 字段的原文。
 * @returns {string | undefined} 面向模型的中文说明，直接作为 deny 的 reason。
 */
function scanCommand(command) {
  const cmd = command

  // --- 规则 1：给只读自动变量赋值 ---
  // 匹配 `$name =`，排除 `==`、`+=`、`$env:NAME`、以及 `'$name ='` 这类引号内文本的误报不重要
  // （宁严勿松：即使误报，模型重写一次的成本远低于删错目录）。
  const assignRe = /(^|[^\w$.])\$([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)/g
  let m
  while ((m = assignRe.exec(cmd)) !== null) {
    const varName = m[2].toUpperCase()
    if (READONLY_VARS.has(varName)) {
      return `命令里对只读自动变量 \`$${m[2]}\` 赋值了。PowerShell 的 \`$${varName}\` 是只读变量`
        + `（变量名大小写不敏感，\`$home\` 和 \`$HOME\` 是同一个变量），赋值会抛一个非终止错误后静默失败，`
        + `变量仍然指向原值（通常是 C:\\Users\\<用户名>），后续命令会拿它当目标路径。`
        + `请改名成 \`$dshHome\` / \`$overlayHome\` 之类，并在任何 Remove-Item 之前先 `
        + `Write-Host 打印一次解析后的绝对路径自检。`
    }
  }

  // --- 规则 2：删除命令指向用户主目录 ---
  if (DELETE_VERBS.test(cmd)) {
    for (const t of USER_HOME_TARGETS) {
      if (t.re.test(cmd)) {
        return `删除命令的目标里出现了 \`${t.label}\`，这是用户主目录范围，几乎不可能是本次任务`
          + `要删的东西。请改成明确的、已经确认过的绝对路径（例如 \`D:\\DS\\agent-desktop\\build\\overlay-home\`），`
          + `并把目标写死成字面量，不要用变量拼接。执行前先加 \`-WhatIf\` 预演一次。`
      }
    }
  }

  // --- 规则 3：递归强删 + 静默吞错 ---
  const hasRecurse = /-(Recurse|Force)\b/i.test(cmd)
  const hasBoth = /-Recurse\b/i.test(cmd) && /-Force\b/i.test(cmd)
  const hasSilently = /-ErrorAction\s+SilentlyContinue/i.test(cmd) || /\$ErrorActionPreference\s*=\s*['"]SilentlyContinue['"]/i.test(cmd)
  if (hasBoth && hasSilently) {
    return '命令同时用了 `-Recurse -Force` 和 `-ErrorAction SilentlyContinue`。'
      + '这个组合会在撞到文件锁时中途停下，同时把所有报错吞掉，看起来像"删干净了"其实没有，'
      + '也很难从日志判断到底删到了哪一步。请去掉 `-ErrorAction SilentlyContinue`，'
      + '让它报错就停；需要跳过个别文件时，用 `-ErrorAction Stop` 配合 `try/catch` 显式处理。'
  }

  return undefined
}

/**
 * 注册 `tools/pre-execute` 守卫。
 *
 * 只处理命令执行类工具（`pwsh` / `bash`），其余调用原样放行。
 * 命中规则时返回 `{ kind: 'deny', reason }`，pipeline 会把它作为 isError 结果回给模型；
 * 模型看到具体原因后会重写命令重试——不做人工确认，不阻塞流程。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - Cordis 上下文。
 */
export function apply(ctx) {
  ctx.on('tools/pre-execute', async (exec, next) => {
    const toolName = exec.name
    if (toolName !== 'pwsh' && toolName !== 'bash') return next()

    const args = exec.arguments
    const command = args && typeof args.command === 'string' ? args.command : undefined
    if (command === undefined || command.trim().length === 0) return next()

    const problem = scanCommand(command)
    if (problem !== undefined) {
      ctx.logger?.warn?.(`[pwsh-guard] 已拦截 ${toolName} 调用 (${exec.callId}): ${problem}`)
      return { kind: 'deny', reason: problem }
    }
    return next()
  })
}

/** 供单元测试直接调用。 */
export { scanCommand, READONLY_VARS }
