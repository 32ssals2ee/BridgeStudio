using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32;

namespace BridgeRemoval
{
    // Package filenames are shared with Bridge Studio. Windows registration is per product.
    static class Registration
    {
        internal const string Product = "MIMI Studio";
        const string Uninstall = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\";
        internal static string Key = Uninstall + "LeafOwO.MIMIStudio";
        internal static string LegacyKey = Uninstall + "LeafOwO.BridgeStudio";
        internal static string Shortcut = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                                                        Product + ".lnk");
        const string Owner = "LeafOwO.MIMIStudio/1";

        internal static string DefaultFolder(string localAppData)
        {
            return Location() ?? Path.Combine(localAppData, "Programs", Product);
        }

        // The legacy key can veto a conflicting target, never authorize changes.
        internal static void CheckLegacy(string root)
        {
            using (var k = Registry.CurrentUser.OpenSubKey(LegacyKey))
            {
                if (k == null) return;
                string legacy = k.GetValue("InstallLocation") as string;
                if (String.IsNullOrWhiteSpace(legacy) || !Path.IsPathRooted(legacy)) return;
                string location = Path.GetFullPath(legacy).TrimEnd('\\') + "\\";
                string target = root.TrimEnd('\\') + "\\";
                RemovalFiles.Require(!target.StartsWith(location, StringComparison.OrdinalIgnoreCase)
                    && !location.StartsWith(target, StringComparison.OrdinalIgnoreCase),
                    "此位置与已登记的 Bridge Studio 目录重叠。请为 MIMI Studio 选择独立目录。");
            }
        }

        internal static string Location()
        {
            using (var k = Registry.CurrentUser.OpenSubKey(Key))
            {
                if (k == null) return null;
                string root = k.GetValue("InstallLocation") as string;
                RemovalFiles.Require((string)k.GetValue("BridgeOwner") == Owner && !String.IsNullOrEmpty(root)
                    && Path.GetFullPath(root) == root, "已有无法识别的安装登记，请先检查 Windows 已安装的应用。");
                return root;
            }
        }

        internal static bool Owns(string root)
        {
            return String.Equals(root, Location(), StringComparison.OrdinalIgnoreCase);
        }

        internal static string Receipt(string root)
        {
            if (!Owns(root)) return null;
            using (var k = Registry.CurrentUser.OpenSubKey(Key))
                return k.GetValue("ManifestSHA256") as string;
        }

        internal static void Check(string root)
        {
            CheckLegacy(root);
            string path = Location();
            RemovalFiles.Require(path == null || String.Equals(path, root, StringComparison.OrdinalIgnoreCase),
                "当前账户已将 MIMI Studio 安装到其他目录。请先升级该目录，或先从 Windows 卸载再选择其他位置。");
        }

        internal static void Install(string root, string version, string digest)
        {
            Check(root);
            using (var k = Registry.CurrentUser.CreateSubKey(Key))
            {
                k.SetValue("BridgeOwner", Owner);
                k.SetValue("InstallLocation", root);
                k.SetValue("UninstallString", "\"" + Path.Combine(root, "卸载 Bridge Studio.exe") + "\" --installed");
                k.SetValue("DisplayIcon", "\"" + Path.Combine(root, "Bridge Studio.exe") + "\",0");
                k.SetValue("Publisher", "LeafOwO");
                k.SetValue("NoModify", 1);
                k.SetValue("NoRepair", 1);
                k.SetValue("DisplayVersion", version);
                k.SetValue("ManifestSHA256", digest);
                k.SetValue("DisplayName", Product);
            }
        }

        // IShellLinkW uses Unicode even when the system code page cannot represent the install path.
        [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IShellLinkW
        {
            void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int size, IntPtr data, uint flags);
            void GetIDList(out IntPtr list);
            void SetIDList(IntPtr list);
            void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder text, int size);
            void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string text);
            void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int size);
            void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string path);
            void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder text, int size);
            void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string text);
            void GetHotkey(out ushort key);
            void SetHotkey(ushort key);
            void GetShowCmd(out int command);
            void SetShowCmd(int command);
            void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int size, out int index);
            void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string path, int index);
            void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
            void Resolve(IntPtr window, uint flags);
            void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
        }

        static void SaveShortcut(string root, string file)
        {
            var type = Type.GetTypeFromCLSID(new Guid("00021401-0000-0000-C000-000000000046"), true);
            var link = (IShellLinkW)Activator.CreateInstance(type);
            try
            {
                link.SetPath(Path.Combine(root, "Bridge Studio.exe"));
                link.SetWorkingDirectory(root);
                link.SetDescription(Product);
                ((System.Runtime.InteropServices.ComTypes.IPersistFile)link).Save(file, true);
            }
            finally { Marshal.ReleaseComObject(link); }
        }

        internal static void CreateShortcut(string root)
        {
            RemovalFiles.Require(Owns(root) && Path.IsPathRooted(Shortcut), "未找到开始菜单目录。");
            using (var k = Registry.CurrentUser.OpenSubKey(Key, true))
            {
                if (File.Exists(Shortcut))
                {
                    string expected = k.GetValue("ShortcutSHA256") as string;
                    const string kept = "已保留同名的开始菜单快捷方式。";
                    RemovalFiles.Require(expected != null, kept);
                    using (var files = new RemovalFiles(Path.GetDirectoryName(Shortcut)))
                    {
                        string id;
                        var existing = files.Read(Shortcut, false, false, out id);
                        RemovalFiles.Require(RemovalFiles.Hash(existing) == expected, kept);
                    }
                    return;
                }
                string temp = Path.Combine(Path.GetDirectoryName(Shortcut), Guid.NewGuid().ToString("N") + ".lnk");
                SaveShortcut(root, temp);
                string digest = RemovalFiles.Hash(File.ReadAllBytes(temp));
                File.Move(temp, Shortcut); // Never overwrite a pre-existing shortcut.
                k.SetValue("ShortcutSHA256", digest);
            }
        }

        // Hold an owned shortcut through confirmation, just like the program files.
        // A busy or read-only shortcut must not be discovered after deleting the app.
        internal sealed class RemovalEntry : IDisposable
        {
            readonly string root, manifest;
            RemovalFiles files;
            FileStream link;
            string id, digest;
            internal string Note = "没有需移除的开始菜单快捷方式。";

            internal RemovalEntry(string root, string manifest)
            {
                this.root = root;
                this.manifest = manifest;
            }

            internal void CheckOwner()
            {
                CheckLegacy(root);
                RemovalFiles.Require(Receipt(root) == manifest, "安装登记与程序清单不符，请先运行安装包修复。");
            }

            internal void Scan()
            {
                CheckOwner();
                using (var k = Registry.CurrentUser.OpenSubKey(Key))
                    digest = k.GetValue("ShortcutSHA256") as string;
                if (digest == null || !File.Exists(Shortcut)) return;
                files = new RemovalFiles(Path.GetDirectoryName(Shortcut));
                var current = files.Read(Shortcut, true, true, out id);
                if (current == null) return;
                if (RemovalFiles.Hash(current) != digest)
                {
                    Note = "已修改的开始菜单快捷方式将保留。";
                    return;
                }
                files.CheckDiscard(current, Shortcut);
                link = current;
                Note = "将移除安装器创建的开始菜单快捷方式。";
            }

            internal void Remove()
            {
                CheckOwner();
                if (link != null) files.Discard(link, Shortcut, id, digest);
                Registry.CurrentUser.DeleteSubKey(Key);
            }

            public void Dispose() { if (files != null) files.Dispose(); }
        }
    }
}
