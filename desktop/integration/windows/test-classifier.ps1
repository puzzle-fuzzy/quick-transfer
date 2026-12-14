param(
  [Parameter(Mandatory)][string]$DllPath,
  [Parameter(Mandatory)][string]$ReportPath
)
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'The classifier regression requires Windows Shell.' }
$dll = (Resolve-Path -LiteralPath $DllPath).Path
$binary = [IO.BinaryReader]::new([IO.File]::OpenRead($dll))
try {
  $binary.BaseStream.Position = 0x3c
  $peOffset = $binary.ReadInt32()
  if ($peOffset -lt 64 -or $peOffset -gt ($binary.BaseStream.Length - 6)) { throw 'Invalid classifier DLL PE header.' }
  $binary.BaseStream.Position = $peOffset
  if ($binary.ReadUInt32() -ne 0x4550) { throw 'Invalid classifier DLL PE signature.' }
  $dllArchitecture = @{ 0x8664 = 'x64'; 0xaa64 = 'arm64'; 0x14c = 'x86' }[[int]($binary.ReadUInt16())]
} finally { $binary.Dispose() }
$hostArchitecture = [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture.ToString().ToLowerInvariant()
if (-not $dllArchitecture -or $dllArchitecture -ne $hostArchitecture) {
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($ReportPath))) | Out-Null
  [ordered]@{ schemaVersion = 1; actualShell = $false; directInvoke = $false; executed = $false; passed = $false; passedCaseCount = 0; reason = 'architecture-mismatch'; dllArchitecture = $dllArchitecture; hostArchitecture = $hostArchitecture } |
    ConvertTo-Json | Set-Content -LiteralPath $ReportPath -Encoding utf8
  throw "Shell classification was not executed: DLL architecture $dllArchitecture does not match host process $hostArchitecture."
}
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('quick-transfer-classifier-' + [Guid]::NewGuid().ToString('N'))
if ([IO.Directory]::Exists($fixture)) { throw 'Refusing an existing classifier fixture directory.' }
[IO.Directory]::CreateDirectory($fixture) | Out-Null

# These are real filesystem objects and a real ZIP, not mocked Shell flags.
try {
  $regular = Join-Path $fixture 'plain.txt'
  $zero = Join-Path $fixture 'zero.dat'
  $unicode = Join-Path $fixture ([string]::Concat([char]0x4e2d, [char]0x6587, '-file.txt'))
  $directory = Join-Path $fixture 'actual-directory'
  $archive = Join-Path $fixture 'actual-archive.zip'
  [IO.File]::WriteAllText($regular, 'plain fixture')
  [IO.File]::WriteAllBytes($zero, [byte[]]@())
  [IO.File]::WriteAllText($unicode, 'unicode filename fixture')
  [IO.Directory]::CreateDirectory($directory) | Out-Null
  Add-Type -AssemblyName System.IO.Compression
  $stream = [IO.File]::Open($archive, [IO.FileMode]::CreateNew)
  try {
    $zip = [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Create, $true)
    try {
      $entry = $zip.CreateEntry('inside.txt')
      $writer = [IO.StreamWriter]::new($entry.Open())
      try { $writer.Write('valid ZIP classifier fixture') } finally { $writer.Dispose() }
    } finally { $zip.Dispose() }
  } finally { $stream.Dispose() }
  $many = [Collections.Generic.List[string]]::new()
  for ($index = 0; $index -lt 33; $index++) {
    $path = Join-Path $fixture ('limit-{0:D2}.dat' -f $index)
    [IO.File]::WriteAllBytes($path, [byte[]]@())
    $many.Add($path)
  }

  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

public static class QuickTransferClassifierRegression {
  [DllImport("ole32.dll")] static extern int CoInitializeEx(IntPtr reserved, uint mode);
  [DllImport("ole32.dll")] static extern void CoUninitialize();
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)] static extern IntPtr LoadLibraryExW(string path, IntPtr file, uint flags);
  [DllImport("kernel32.dll", CharSet=CharSet.Ansi, ExactSpelling=true, SetLastError=true)] static extern IntPtr GetProcAddress(IntPtr module, string name);
  [DllImport("kernel32.dll")] [return: MarshalAs(UnmanagedType.Bool)] static extern bool FreeLibrary(IntPtr module);
  [DllImport("shell32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)] static extern int SHParseDisplayName(string path, IntPtr context, out IntPtr pidl, uint mask, IntPtr attributes);
  [DllImport("shell32.dll")] static extern int SHCreateShellItemArrayFromIDLists(uint count, [In] IntPtr[] pidls, out IntPtr items);
  [DllImport("shell32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)] static extern int SHCreateItemFromParsingName(string path, IntPtr context, ref Guid iid, out IntPtr item);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int ClassObject(ref Guid clsid, ref Guid iid, out IntPtr factory);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int CreateInstance(IntPtr self, IntPtr outer, ref Guid iid, out IntPtr instance);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetState(IntPtr self, IntPtr items, [MarshalAs(UnmanagedType.Bool)] bool slow, out uint state);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetAttributes(IntPtr self, uint mask, out uint attributes);
  public sealed class CaseResult {
    public string Name; public int Count; public bool ExpectedEnabled; public uint State; public int Hresult; public bool Passed;
  }
  public sealed class Report {
    public uint ZipShellAttributes; public bool ZipHasFilesystemFolderAndStream; public uint ZipFilesystemAttributes;
    public CaseResult[] Cases; public bool Passed; public bool UsedRealShellItemArrays=true; public bool CalledInvoke=false;
  }
  static T Method<T>(IntPtr instance, int slot) where T:class {
    IntPtr method=Marshal.ReadIntPtr(Marshal.ReadIntPtr(instance), slot*IntPtr.Size);
    return (T)(object)Marshal.GetDelegateForFunctionPointer(method, typeof(T));
  }
  static void Check(int result) { Marshal.ThrowExceptionForHR(result); }
  static CaseResult Classify(IntPtr command, string name, string[] paths, bool expected) {
    var pidls=new List<IntPtr>(); IntPtr items=IntPtr.Zero;
    try {
      foreach (string path in paths) { IntPtr pidl; Check(SHParseDisplayName(path,IntPtr.Zero,out pidl,0,IntPtr.Zero)); pidls.Add(pidl); }
      Check(SHCreateShellItemArrayFromIDLists((uint)pidls.Count,pidls.ToArray(),out items));
      uint state;
      // IUnknown(0-2), GetTitle(3), GetIcon(4), GetToolTip(5), GetCanonicalName(6), GetState(7).
      int result=Method<GetState>(command,7)(command,items,true,out state);
      return new CaseResult { Name=name, Count=paths.Length, ExpectedEnabled=expected, State=state, Hresult=result, Passed=result>=0 && state==(expected?0u:2u) };
    } finally {
      if(items!=IntPtr.Zero) Marshal.Release(items);
      foreach(IntPtr pidl in pidls) Marshal.FreeCoTaskMem(pidl);
    }
  }
  static Report RunSta(string dll,string archive,string zero,string unicode,string directory,string regular,string[] many) {
    Check(CoInitializeEx(IntPtr.Zero,2)); IntPtr module=IntPtr.Zero,factory=IntPtr.Zero,command=IntPtr.Zero,zipItem=IntPtr.Zero;
    try {
      module=LoadLibraryExW(dll,IntPtr.Zero,0x00000100|0x00001000);
      if(module==IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      IntPtr address=GetProcAddress(module,"DllGetClassObject"); if(address==IntPtr.Zero) throw new InvalidOperationException("Missing DllGetClassObject export");
      var getClass=(ClassObject)Marshal.GetDelegateForFunctionPointer(address,typeof(ClassObject));
      Guid clsid=new Guid("B9D45E8C-E983-4DBA-A07E-786DEACF401F"), iidFactory=new Guid("00000001-0000-0000-C000-000000000046"), iidCommand=new Guid("A08CE4D0-FA25-44AB-B57C-C7B1C323E0B9");
      Check(getClass(ref clsid,ref iidFactory,out factory));
      Check(Method<CreateInstance>(factory,3)(factory,IntPtr.Zero,ref iidCommand,out command));
      Guid iidItem=new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");
      Check(SHCreateItemFromParsingName(archive,IntPtr.Zero,ref iidItem,out zipItem));
      uint zipFlags; Check(Method<GetAttributes>(zipItem,6)(zipItem,0x60400000,out zipFlags));
      var cases=new List<CaseResult>();
      cases.Add(Classify(command,"valid-zip",new[]{archive},true));
      cases.Add(Classify(command,"zero-byte-file",new[]{zero},true));
      cases.Add(Classify(command,"unicode-file",new[]{unicode},true));
      cases.Add(Classify(command,"actual-directory",new[]{directory},false));
      cases.Add(Classify(command,"zip-and-regular-file",new[]{archive,regular},true));
      cases.Add(Classify(command,"file-and-directory",new[]{regular,directory},false));
      var thirtyTwo=new string[32]; Array.Copy(many,thirtyTwo,32);
      cases.Add(Classify(command,"32-files",thirtyTwo,true));
      cases.Add(Classify(command,"33-files",many,false));
      bool all=(zipFlags&0x60400000)==0x60400000;
      foreach(var item in cases) all &= item.Passed;
      return new Report { ZipShellAttributes=zipFlags, ZipHasFilesystemFolderAndStream=(zipFlags&0x60400000)==0x60400000, ZipFilesystemAttributes=(uint)System.IO.File.GetAttributes(archive), Cases=cases.ToArray(), Passed=all };
    } finally {
      if(zipItem!=IntPtr.Zero) Marshal.Release(zipItem);
      if(command!=IntPtr.Zero) Marshal.Release(command);
      if(factory!=IntPtr.Zero) Marshal.Release(factory);
      if(module!=IntPtr.Zero) FreeLibrary(module);
      CoUninitialize();
    }
  }
  public static Report Run(string dll,string archive,string zero,string unicode,string directory,string regular,string[] many) {
    Report result=null; Exception failure=null;
    var thread=new Thread(()=>{try{result=RunSta(dll,archive,zero,unicode,directory,regular,many);}catch(Exception error){failure=error;}});
    thread.SetApartmentState(ApartmentState.STA); thread.Start(); thread.Join();
    if(failure!=null) throw new InvalidOperationException("Windows Shell classifier regression failed",failure);
    return result;
  }
}
'@
  $result = [QuickTransferClassifierRegression]::Run($dll, $archive, $zero, $unicode, $directory, $regular, $many.ToArray())
  $report = [ordered]@{
    schemaVersion = 1
    actualShell = $true
    directInvoke = $false
    executed = $true
    passed = [bool]$result.Passed
    passedCaseCount = @($result.Cases | Where-Object { $_.Passed }).Count
    caseCount = $result.Cases.Count
    dllArchitecture = $dllArchitecture
    hostArchitecture = $hostArchitecture
    dllSha256 = (Get-FileHash -LiteralPath $dll -Algorithm SHA256).Hash.ToLowerInvariant()
    classification = $result
  }
  $json = $report | ConvertTo-Json -Depth 8
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($ReportPath))) | Out-Null
  $json | Set-Content -LiteralPath $ReportPath -Encoding utf8
  Write-Output $json
  if (-not $result.Passed) { throw 'Shell classification failed, or ZIP did not reproduce FILESYSTEM|FOLDER|STREAM; inspect classifier report.' }
} finally {
  # Only this newly-created temporary fixture is owned by the regression.
  if ([IO.Directory]::Exists($fixture)) { [IO.Directory]::Delete($fixture, $true) }
}
