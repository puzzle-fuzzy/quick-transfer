// Original implementation. Runs one native handoff for an entire Explorer selection.
#include <windows.h>
#include <shobjidl.h>
#include <shlobj.h>
#include <shlwapi.h>
#include <sddl.h>
#include <aclapi.h>
#include <atomic>
#include <memory>
#include <string>
#include <vector>
#include <cstdint>

namespace {
const CLSID kClassId = {0xb9d45e8c, 0xe983, 0x4dba, {0xa0, 0x7e, 0x78, 0x6d, 0xea, 0xcf, 0x40, 0x1f}};
constexpr wchar_t kClassKey[] = L"Software\\Classes\\CLSID\\{B9D45E8C-E983-4DBA-A07E-786DEACF401F}";
constexpr size_t kMaxBytes = 2 * 1024 * 1024;
std::atomic<long> g_objects{0};

struct Handle {
  HANDLE value = INVALID_HANDLE_VALUE;
  ~Handle() { if (value != INVALID_HANDLE_VALUE && value != nullptr) CloseHandle(value); }
};
struct LocalFreeDeleter { void operator()(void* value) const { if (value) LocalFree(value); } };
using LocalMemory = std::unique_ptr<void, LocalFreeDeleter>;
struct CoFreeDeleter { void operator()(void* value) const { CoTaskMemFree(value); } };
using CoMemory = std::unique_ptr<void, CoFreeDeleter>;

HRESULT Error() { return HRESULT_FROM_WIN32(GetLastError()); }
bool Reparse(const std::wstring& path) {
  const DWORD flags = GetFileAttributesW(path.c_str());
  return flags == INVALID_FILE_ATTRIBUTES || (flags & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
}
HRESULT PrivateSecurity(PSECURITY_DESCRIPTOR* result) {
  Handle token;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.value)) return Error();
  DWORD required = 0;
  GetTokenInformation(token.value, TokenUser, nullptr, 0, &required);
  if (!required) return Error();
  std::vector<BYTE> bytes(required);
  if (!GetTokenInformation(token.value, TokenUser, bytes.data(), required, &required)) return Error();
  LPWSTR rawSid = nullptr;
  if (!ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(bytes.data())->User.Sid, &rawSid)) return Error();
  LocalMemory sid(rawSid);
  // Protected DACL: current user + SYSTEM only. Do not inherit a permissive parent ACL.
  const std::wstring sddl = L"D:P(A;;FA;;;SY)(A;;FA;;;" + std::wstring(rawSid) + L")";
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, result, nullptr)) return Error();
  return S_OK;
}
HRESULT EnsurePrivateDirectory(const std::wstring& path, PSECURITY_DESCRIPTOR descriptor) {
  SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), descriptor, FALSE};
  if (!CreateDirectoryW(path.c_str(), &attributes) && GetLastError() != ERROR_ALREADY_EXISTS) return Error();
  if (Reparse(path) || !(GetFileAttributesW(path.c_str()) & FILE_ATTRIBUTE_DIRECTORY)) return E_ACCESSDENIED;
  BOOL present = FALSE, defaulted = FALSE; PACL acl = nullptr;
  if (!GetSecurityDescriptorDacl(descriptor, &present, &acl, &defaulted) || !present) return E_ACCESSDENIED;
  const DWORD code = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
      DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, nullptr, nullptr, acl, nullptr);
  return HRESULT_FROM_WIN32(code);
}
void Append32(std::vector<BYTE>& data, uint32_t value) {
  for (int index = 0; index != 4; ++index) data.push_back(static_cast<BYTE>(value >> (index * 8)));
}
HRESULT Selection(IShellItemArray* items, std::vector<std::wstring>& paths) {
  if (!items) return E_INVALIDARG;
  DWORD count = 0; HRESULT hr = items->GetCount(&count);
  if (FAILED(hr)) return hr;
  if (!count || count > 32) return HRESULT_FROM_WIN32(ERROR_TOO_MANY_NAMES);
  for (DWORD index = 0; index < count; ++index) {
    IShellItem* item = nullptr;
    hr = items->GetItemAt(index, &item); if (FAILED(hr)) return hr;
    SFGAOF flags = 0; hr = item->GetAttributes(SFGAO_FILESYSTEM, &flags);
    LPWSTR raw = nullptr;
    if (SUCCEEDED(hr) && (flags & SFGAO_FILESYSTEM)) hr = item->GetDisplayName(SIGDN_FILESYSPATH, &raw);
    else hr = HRESULT_FROM_WIN32(ERROR_DIRECTORY);
    item->Release(); CoMemory memory(raw);
    if (FAILED(hr)) return hr;
    if (!raw) return E_UNEXPECTED;
    const std::wstring path(raw);
    if (path.empty() || path.size() > 32768) return HRESULT_FROM_WIN32(ERROR_FILENAME_EXCED_RANGE);
    // ZIP files are Shell folders as well as streams. Only a real filesystem
    // directory is excluded; namespace-container flags do not identify one.
    const DWORD attributes = GetFileAttributesW(path.c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES) return Error();
    if (attributes & FILE_ATTRIBUTE_DIRECTORY) return HRESULT_FROM_WIN32(ERROR_DIRECTORY);
    paths.push_back(path);
  }
  return S_OK;
}
HRESULT Executable(std::wstring& executable) {
  DWORD bytes = 0;
  LONG code = RegGetValueW(HKEY_CURRENT_USER, kClassKey, L"AppPath", RRF_RT_REG_SZ, nullptr, nullptr, &bytes);
  if (code != ERROR_SUCCESS || bytes > 65536 || bytes < sizeof(wchar_t)) return HRESULT_FROM_WIN32(code == ERROR_SUCCESS ? ERROR_INVALID_DATA : code);
  std::vector<wchar_t> buffer(bytes / sizeof(wchar_t) + 1, L'\0');
  code = RegGetValueW(HKEY_CURRENT_USER, kClassKey, L"AppPath", RRF_RT_REG_SZ, nullptr, buffer.data(), &bytes);
  if (code != ERROR_SUCCESS) return HRESULT_FROM_WIN32(code);
  executable.assign(buffer.data());
  if (executable.find(L'"') != std::wstring::npos || PathIsRelativeW(executable.c_str()) || Reparse(executable)) return E_ACCESSDENIED;
  if (GetFileAttributesW(executable.c_str()) & FILE_ATTRIBUTE_DIRECTORY) return E_ACCESSDENIED;
  return S_OK;
}
HRESULT Handoff(const std::vector<std::wstring>& paths) {
  std::vector<BYTE> bytes{'Q','T','F','D','R','O','P','1'};
  Append32(bytes, static_cast<uint32_t>(paths.size()));
  for (const auto& path : paths) {
    Append32(bytes, static_cast<uint32_t>(path.size()));
    for (const wchar_t unit : path) { bytes.push_back(static_cast<BYTE>(unit)); bytes.push_back(static_cast<BYTE>(unit >> 8)); }
    if (bytes.size() > kMaxBytes) return HRESULT_FROM_WIN32(ERROR_BUFFER_OVERFLOW);
  }
  std::wstring executable; HRESULT hr = Executable(executable); if (FAILED(hr)) return hr;
  PWSTR localAppData = nullptr;
  hr = SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &localAppData); if (FAILED(hr)) return hr;
  CoMemory base(localAppData);
  std::wstring appDirectory = std::wstring(localAppData) + L"\\quick-transfer";
  PSECURITY_DESCRIPTOR rawDescriptor = nullptr;
  hr = PrivateSecurity(&rawDescriptor); if (FAILED(hr)) return hr;
  LocalMemory descriptor(rawDescriptor);
  // The parent may hold other application data; only shell-drop gets a protected DACL.
  if (!CreateDirectoryW(appDirectory.c_str(), nullptr) && GetLastError() != ERROR_ALREADY_EXISTS) return Error();
  if (Reparse(appDirectory)) return E_ACCESSDENIED;
  const std::wstring inbox = appDirectory + L"\\shell-drop";
  hr = EnsurePrivateDirectory(inbox, rawDescriptor); if (FAILED(hr)) return hr;
  GUID guid{}; hr = CoCreateGuid(&guid); if (FAILED(hr)) return hr;
  wchar_t guidText[40]{}; if (!StringFromGUID2(guid, guidText, 40)) return E_FAIL;
  std::wstring name;
  for (const wchar_t unit : guidText) {
    if ((unit >= L'0' && unit <= L'9') || (unit >= L'a' && unit <= L'f') || (unit >= L'A' && unit <= L'F')) name.push_back(unit);
  }
  const std::wstring manifest = inbox + L"\\" + name + L".qtfdrop";
  SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), rawDescriptor, FALSE};
  {
    Handle file;
    file.value = CreateFileW(manifest.c_str(), GENERIC_WRITE, 0, &attributes, CREATE_NEW, FILE_ATTRIBUTE_TEMPORARY, nullptr);
    if (file.value == INVALID_HANDLE_VALUE) return Error();
    DWORD written = 0;
    if (!WriteFile(file.value, bytes.data(), static_cast<DWORD>(bytes.size()), &written, nullptr)) hr = Error();
    else if (written != bytes.size()) hr = HRESULT_FROM_WIN32(ERROR_WRITE_FAULT);
    else if (!FlushFileBuffers(file.value)) hr = Error();
  }
  if (FAILED(hr)) { DeleteFileW(manifest.c_str()); return hr; }
  // User-selected paths never appear in a command line. Only two trusted file paths
  // are quoted; quotes cannot occur in a valid Win32 path and neither ends in '\'.
  std::wstring command = L"\"" + executable + L"\" --shell-manifest \"" + manifest + L"\"";
  STARTUPINFOW startup{}; startup.cb = sizeof(startup); PROCESS_INFORMATION process{};
  if (!CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, FALSE, 0, nullptr, nullptr, &startup, &process)) {
    hr = Error(); DeleteFileW(manifest.c_str()); return hr;
  }
  CloseHandle(process.hThread); CloseHandle(process.hProcess);
  return S_OK;
}

class Command final : public IExplorerCommand {
  std::atomic<ULONG> references_{1};
public:
  Command() { ++g_objects; }
  ~Command() { --g_objects; }
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void** object) override {
    if (!object) return E_POINTER;
    *object = nullptr;
    if (iid == IID_IUnknown || iid == __uuidof(IExplorerCommand)) *object = static_cast<IExplorerCommand*>(this);
    if (!*object) return E_NOINTERFACE;
    AddRef(); return S_OK;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++references_; }
  ULONG STDMETHODCALLTYPE Release() override { const ULONG remaining = --references_; if (!remaining) delete this; return remaining; }
  HRESULT STDMETHODCALLTYPE GetTitle(IShellItemArray*, LPWSTR* title) override { return SHStrDupW(L"发送到其他设备", title); }
  HRESULT STDMETHODCALLTYPE GetIcon(IShellItemArray*, LPWSTR* icon) override {
    std::wstring path; const HRESULT hr = Executable(path); return FAILED(hr) ? hr : SHStrDupW((L"\"" + path + L"\",0").c_str(), icon);
  }
  HRESULT STDMETHODCALLTYPE GetToolTip(IShellItemArray*, LPWSTR* tip) override { if (!tip) return E_POINTER; *tip = nullptr; return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetCanonicalName(GUID* name) override { if (!name) return E_POINTER; *name = kClassId; return S_OK; }
  HRESULT STDMETHODCALLTYPE GetState(IShellItemArray* items, BOOL, EXPCMDSTATE* state) override {
    if (!state) return E_POINTER;
    *state = ECS_HIDDEN;
    std::vector<std::wstring> paths;
    if (SUCCEEDED(Selection(items, paths))) *state = ECS_ENABLED;
    return S_OK;
  }
  HRESULT STDMETHODCALLTYPE Invoke(IShellItemArray* items, IBindCtx*) override {
    std::vector<std::wstring> paths; HRESULT hr = Selection(items, paths);
    if (SUCCEEDED(hr)) hr = Handoff(paths);
    if (FAILED(hr)) MessageBoxW(nullptr, L"无法打开文件选择。请确认快传已安装，并一次选择不超过32个文件。", L"发送到其他设备", MB_OK | MB_ICONERROR);
    return hr;
  }
  HRESULT STDMETHODCALLTYPE GetFlags(EXPCMDFLAGS* flags) override { if (!flags) return E_POINTER; *flags = ECF_DEFAULT; return S_OK; }
  HRESULT STDMETHODCALLTYPE EnumSubCommands(IEnumExplorerCommand** commands) override { if (!commands) return E_POINTER; *commands = nullptr; return E_NOTIMPL; }
};

class Factory final : public IClassFactory {
  std::atomic<ULONG> references_{1};
public:
  Factory() { ++g_objects; }
  ~Factory() { --g_objects; }
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void** object) override {
    if (!object) return E_POINTER; *object = nullptr;
    if (iid == IID_IUnknown || iid == IID_IClassFactory) *object = static_cast<IClassFactory*>(this);
    if (!*object) return E_NOINTERFACE; AddRef(); return S_OK;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++references_; }
  ULONG STDMETHODCALLTYPE Release() override { const ULONG remaining = --references_; if (!remaining) delete this; return remaining; }
  HRESULT STDMETHODCALLTYPE CreateInstance(IUnknown* outer, REFIID iid, void** object) override {
    if (outer) return CLASS_E_NOAGGREGATION;
    auto* command = new (std::nothrow) Command(); if (!command) return E_OUTOFMEMORY;
    const HRESULT hr = command->QueryInterface(iid, object); command->Release(); return hr;
  }
  HRESULT STDMETHODCALLTYPE LockServer(BOOL lock) override { if (lock) ++g_objects; else --g_objects; return S_OK; }
};
} // namespace

extern "C" HRESULT __stdcall DllCanUnloadNow() { return g_objects.load() == 0 ? S_OK : S_FALSE; }
extern "C" HRESULT __stdcall DllGetClassObject(REFCLSID clsid, REFIID iid, void** object) {
  if (clsid != kClassId) return CLASS_E_CLASSNOTAVAILABLE;
  auto* factory = new (std::nothrow) Factory(); if (!factory) return E_OUTOFMEMORY;
  const HRESULT hr = factory->QueryInterface(iid, object); factory->Release(); return hr;
}
