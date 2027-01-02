param([int]$TestProcess,[string]$Target)
$ErrorActionPreference="Stop"
# UI test only. Restrict automation to the child launched with a disposable profile.
$process=Get-Process -Id $TestProcess
if($process.ProcessName -ne "xim3k-hub" -or !$env:HUB_TEST_PARENT) {throw "Missing test process"}
$info=Get-CimInstance Win32_Process -Filter "ProcessId=$TestProcess"
if($info.ParentProcessId -ne [int]$env:HUB_TEST_PARENT){throw "Unrelated process"}
$full=[IO.Path]::GetFullPath($Target)
$root=[IO.Path]::GetFullPath($env:HUB_TEST_ROOT).TrimEnd('\') + '\'
if(!$full.StartsWith($root,[StringComparison]::OrdinalIgnoreCase)){throw "Outside the test directory"}
if($full.EndsWith('.png') -and (Test-Path -LiteralPath $full)){throw "Use a fresh output directory"}
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class TestPicker {
  public delegate bool Callback(IntPtr h,IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(Callback callback,IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent,Callback callback,IntPtr l);
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h,out int pid);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern int GetClassName(IntPtr h,StringBuilder name,int n);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr h,int m,IntPtr w,string text);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h,int m,IntPtr w,IntPtr l);
  static string Kind(IntPtr h){StringBuilder s=new StringBuilder(100);GetClassName(h,s,100);return s.ToString();}
  public static bool Fill(int pid,string path) {
    bool found=false;
    EnumWindows(delegate(IntPtr h,IntPtr p){
      int owner;GetWindowThreadProcessId(h,out owner);
      if(owner!=pid||!IsWindowVisible(h)||Kind(h)!="#32770")return true;
      IntPtr field=IntPtr.Zero,ok=IntPtr.Zero;
      EnumChildWindows(h,delegate(IntPtr c,IntPtr a){
        if(!IsWindowVisible(c))return true;
        string type=Kind(c);
        int id=GetDlgCtrlID(c);
        if(type=="Edit" && (id==1001||id==1148||id==1152))field=c;
        if(type=="Button" && id==1)ok=c;
        return true;
      },IntPtr.Zero);
      if(ok==IntPtr.Zero||field==IntPtr.Zero)return true;
      if(SendMessage(field,12,IntPtr.Zero,path)==IntPtr.Zero)return true;
      System.Threading.Thread.Sleep(120);
      found=PostMessage(ok,245,IntPtr.Zero,IntPtr.Zero);
      return false;
    },IntPtr.Zero);
    return found;
  }
}
"@
for($i=0;$i -lt 60;$i++){
  if([TestPicker]::Fill($TestProcess,$Target)){exit 0}
  Start-Sleep -Milliseconds 100
}
throw "No matching dialog"
