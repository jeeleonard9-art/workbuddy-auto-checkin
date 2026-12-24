' Silent launcher: wscript is a GUI-subsystem binary, so no console window flashes.
Option Explicit
Dim fso, here, shell, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
cmd = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & here & "\daily-checkin.ps1"""
WScript.Quit shell.Run(cmd, 0, True)
