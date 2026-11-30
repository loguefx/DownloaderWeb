' run-hidden.vbs - starts a program with NO window (used by install-task.ps1).
'   wscript.exe run-hidden.vbs "C:\path\node.exe" "C:\app\scripts\engine-supervisor.js" [--git-pull]
' A visible console is what froze the engine (clicking in it pauses the
' program) and what stopped it (closing the window).
Dim sh, i, cmd
Set sh = CreateObject("WScript.Shell")
cmd = ""
For i = 0 To WScript.Arguments.Count - 1
  cmd = cmd & """" & WScript.Arguments(i) & """ "
Next
sh.Run Trim(cmd), 0, False
