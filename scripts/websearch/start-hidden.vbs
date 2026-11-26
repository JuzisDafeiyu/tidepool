Set fso = CreateObject("Scripting.FileSystemObject")
base = fso.GetParentFolderName(fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName)))
Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = base
shell.Run "cmd /c node node_modules\tsx\dist\cli.mjs scripts\websearch\server.ts >> logs\websearch.log 2>&1", 0, False
