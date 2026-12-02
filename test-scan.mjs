import { scanCommand } from './index.js'

const cases = [
  ['真实事故命令', "$root='D:\\DS\\agent-desktop\\build\\overlay-root'\n$home='D:\\DS\\agent-desktop\\build\\overlay-home'\n$ws='D:\\DS\\agent-desktop\\build\\overlay-ws'\nRemove-Item $root,$home,$ws -Recurse -Force -ErrorAction SilentlyContinue"],
  ['递归强删+静默', "Remove-Item 'D:\\tmp\\build' -Recurse -Force -ErrorAction SilentlyContinue"],
  ['删主目录', "Remove-Item C:\\Users\\someone\\Desktop -Recurse -Force"],
  ['删主目录变量', "Remove-Item $env:USERPROFILE\\Downloads -Recurse"],
  ['给 $PID 赋值', "$PID = 1234"],
  ['安全：给 $dshHome 赋值', "$dshHome='D:\\DS\\build\\overlay-home'\nRemove-Item $dshHome -Recurse -Force"],
  ['安全：普通命令', "Get-ChildItem D:\\DS\\agent-desktop -Force"],
  ['安全：比较运算', "if ($x == 1) { Write-Host 'ok' }"],
  ['安全：-WhatIf 预演', "Remove-Item 'D:\\tmp\\a' -Recurse -Force -WhatIf"],
  ['安全：$PWD 可写', "$PWD = 'D:\\DS'"],
]

let pass = 0, fail = 0
cases.forEach(([label, cmd], i) => {
  const r = scanCommand(cmd)
  const tag = r ? 'DENY' : 'pass'
  const expected = label.startsWith('安全') ? 'pass' : 'DENY'
  const ok = tag === expected
  if (ok) pass++; else fail++
  console.log(`${String(i + 1).padStart(2)}. [${tag}]${ok ? '' : '  <-- 与预期不符'} ${label}`)
})
console.log(`\n通过 ${pass} / ${cases.length}，失败 ${fail}`)
