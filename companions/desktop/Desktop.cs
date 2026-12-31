using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Runtime.InteropServices;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.Versioning;
using System.Linq;
using System.Net;
using System.Text;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("Bridge Studio")]
[assembly: AssemblyProduct("Bridge Studio Desktop")]
[assembly: AssemblyDescription("Bridge Studio · 创作工作台")]
[assembly: AssemblyVersion("0.33.1.0")]
[assembly: TargetFramework(".NETFramework,Version=v4.8")]

namespace BridgeDesktop
{
    static class Program
    {
        internal static bool CpuOnly;
        [STAThread]
        static int Main(string[] args)
        {
            // Keep the command path independent of WinForms and WebView2, even at JIT time.
            CpuOnly = args.Length == 1 && args[0] == "--cpu";
            if (args.Length != 0 && !CpuOnly)
            {
                try { return LocalService.Command(args); }
                catch (Exception) { return 1; }
            }
            return OpenDesktop();
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        static int OpenDesktop()
        {
            try
            {
                Directory.SetCurrentDirectory(LocalService.Root);
                string name = @"Local\" + LocalService.Name;
                bool first;
                using (var wake = new EventWaitHandle(false, EventResetMode.AutoReset, name + "-activate"))
                using (var single = new Mutex(false, name, out first))
                {
                    if (!first) return RequestActivation(name, wake);
                    return Run(wake);
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show("桌面组件初始化失败，请检查 desktop 目录与 WebView2 运行时。\n" + ex.GetType().Name,
                    "Bridge Studio", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }

        // Serialize only repeat launches. A stale reply cannot satisfy a newer request.
        static int RequestActivation(string name, EventWaitHandle wake)
        {
            using (var gate = new Mutex(false, name + "-activation-gate"))
            {
                try { if (!gate.WaitOne(5000)) return 1; }
                catch (AbandonedMutexException) { } // This caller now owns the gate.
                try
                {
                    var nonce = Guid.NewGuid();
                    using (var reply = new EventWaitHandle(false, EventResetMode.AutoReset,
                                                           name + "-ready-" + nonce.ToString("N")))
                    using (var request = MemoryMappedFile.CreateOrOpen(name + "-request", 16))
                    using (var slot = request.CreateViewAccessor(0, 16))
                    {
                        slot.WriteArray(0, nonce.ToByteArray(), 0, 16);
                        wake.Set();
                        return reply.WaitOne(5000) ? 0 : 1;
                    }
                }
                finally { gate.ReleaseMutex(); }
            }
        }

        static void Activate(StudioWindow main)
        {
            string name = @"Local\" + LocalService.Name;
            var bytes = new byte[16];
            try
            {
                using (var request = MemoryMappedFile.OpenExisting(name + "-request", MemoryMappedFileRights.Read))
                using (var slot = request.CreateViewAccessor(0, 16, MemoryMappedFileAccess.Read))
                    if (slot.ReadArray(0, bytes, 0, bytes.Length) != bytes.Length) return;
                string key = name + "-ready-" + new Guid(bytes).ToString("N");
                main.BeginInvoke((Action)async delegate {
                    try
                    {
                        EventWaitHandle reply;
                        if (main.IsDisposed || !EventWaitHandle.TryOpenExisting(key, out reply)) return;
                        using (reply)
                            if (await main.BringBackAsync()) reply.Set();
                    }
                    catch (OperationCanceledException) { } // Closing during restoration.
                    catch (InvalidOperationException) { } // The form was disposed.
                    catch (UnauthorizedAccessException) { }
                });
            }
            catch (IOException) { } // The requesting process already exited.
            catch (UnauthorizedAccessException) { }
            catch (InvalidOperationException) { } // The window has already closed.
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        static int Run(EventWaitHandle wake)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            CoreWebView2Environment.SetLoaderDllFolderPath(Path.Combine(LocalService.Root, "desktop"));
            using (var service = new LocalService())
            using (var exit = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\" + LocalService.Name + "-exit-request"))
            using (var main = new StudioWindow(service, false))
            {
                RegisteredWaitHandle activation = null, exitRequest = null;
                service.Stopped += main.ServerStopped;
                main.Shown += async delegate {
                    activation = ThreadPool.RegisterWaitForSingleObject(wake, (state, timedOut) => {
                        Activate(main);
                    }, null, Timeout.Infinite, false);
                    exitRequest = ThreadPool.RegisterWaitForSingleObject(exit, (state, timedOut) => {
                        try { main.BeginInvoke((Action)(() => main.RequestClose(CloseIntent.Exit))); }
                        catch (InvalidOperationException) { } // Window already disposed.
                    }, null, Timeout.Infinite, false);
                    await main.StartAsync();
                };
                try { Application.Run(main); }
                finally
                {
                    if (activation != null) activation.Unregister(null);
                    if (exitRequest != null) exitRequest.Unregister(null);
                    service.Stopped -= main.ServerStopped;
                }
                return main.Failed ? 1 : 0;
            }
        }
    }

    sealed class StudioWindow : Form
    {
        readonly LocalService service;
        readonly CancellationTokenSource closing = new CancellationTokenSource();
        readonly WebView2 view;
        readonly Label state;
        readonly bool secondary;
        CoreWebView2Environment environment;
        bool ready, closed, suspending, hidden, quitting;
        FormWindowState previous = FormWindowState.Normal;
        public bool Failed { get; private set; }

        public StudioWindow(LocalService local, bool popup)
        {
            service = local;
            secondary = popup;
            Text = popup ? "Bridge Studio · 工具" : "Bridge Studio";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            StartPosition = FormStartPosition.CenterScreen;
            AutoScaleMode = AutoScaleMode.Dpi;
            var area = Screen.FromPoint(Cursor.Position).WorkingArea;
            Size = new Size(Math.Min(area.Width, popup ? 1120 : 1440), Math.Min(area.Height, popup ? 780 : 940));
            MinimumSize = new Size(480, 400);
            BackColor = Color.FromArgb(20, 24, 34);
            if (!popup) WindowState = FormWindowState.Maximized;
            state = new Label { Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter,
                ForeColor = Color.FromArgb(226, 232, 242), Font = new Font("Microsoft YaHei UI", 12),
                Text = "Bridge Studio\n\n正在打开工作台…" };
            view = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = BackColor };
            Controls.Add(view);
            Controls.Add(state);
            state.BringToFront();
            previous = WindowState;
            Resize += delegate {
                if (WindowState != FormWindowState.Minimized) previous = WindowState;
                FramePadding();
                UpdateVisibility();
            };
            // PerMonitorV2 handles the suggested bounds. Redraw at native DPI; do not scale CSS or zoom.
            DpiChanged += delegate { if (!closed && !view.IsDisposed) { PerformLayout(); view.Invalidate(); } };
            if (!popup)
            {
                FormClosing += delegate(object sender, FormClosingEventArgs args) {
                    if (args.CloseReason != CloseReason.UserClosing || quitting || Failed) return;
                    args.Cancel = true;
                    RequestClose(CloseIntent.Window);
                };
            }
            FormClosed += delegate {
                closed = true;
                closing.Cancel();
                if (pendingPage != null) pendingPage.Cancel();
                foreach (Form child in OwnedForms) child.Dispose();
                CloseNative();
                view.Dispose();
            };
        }

        bool closePending, hiddenWithOwner;
        CloseRequest pendingPage;

        string AskClose()
        {
            using (var dialog = new Form { Text = "关闭主窗口", StartPosition = FormStartPosition.CenterParent,
                FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false, MinimizeBox = false,
                ShowInTaskbar = false, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink,
                Font = SystemFonts.MessageBoxFont, AutoScaleMode = AutoScaleMode.Dpi })
            {
                var choices = new FlowLayoutPanel { AutoSize = true, Padding = new Padding(16),
                    FlowDirection = FlowDirection.TopDown, WrapContents = false };
                choices.Controls.Add(new Label { AutoSize = true, Margin = new Padding(3, 3, 3, 12),
                    Text = "选择后将记住本次操作。可在托盘菜单里修改或恢复询问。" });
                string[] labels = { "挂起到托盘，保留页面", "释放界面，进入纯后台", "完全退出，停止后台服务",
                    "智能判断，有任务时进入纯后台，空闲时退出" };
                string selected = null;
                for (int i = 0; i < labels.Length; i++)
                {
                    string value = ClosePreference.Choices[i];
                    var option = new Button { Text = labels[i], AutoSize = true, MinimumSize = new Size(340, 36),
                        TextAlign = ContentAlignment.MiddleLeft, DialogResult = DialogResult.OK };
                    option.Click += delegate { selected = value; };
                    choices.Controls.Add(option);
                }
                var cancel = new Button { Text = "取消", AutoSize = true, DialogResult = DialogResult.Cancel,
                    Anchor = AnchorStyles.Right, Margin = new Padding(3, 12, 3, 3) };
                dialog.CancelButton = cancel;
                choices.Controls.Add(cancel);
                dialog.Controls.Add(choices);
                return dialog.ShowDialog(this) == DialogResult.OK ? selected : null;
            }
        }

        public void RequestClose(CloseIntent intent)
        {
            if (closed || secondary || quitting || closePending) return;
            closePending = true;
            // Leave both WM_CLOSE and WebView callbacks before starting any modal UI.
            BeginInvoke((Action)(() => CloseAsync(intent)));
        }

        void VerifyPage(CloseRequest request)
        {
            if (closed || Failed || view.IsDisposed || documentId == null || request.Document != documentId ||
                !ShelfPage(request.Source) || view.CoreWebView2.Source != request.Source || !service.OwnsPort)
                throw new InvalidOperationException();
        }

        async Task<bool> ConfirmPage(CloseRequest request)
        {
            VerifyPage(request);
            using (var reader = new StreamReader(Assembly.GetExecutingAssembly().GetManifestResourceStream("before-close.js")))
            {
                string script = reader.ReadToEnd() + "('" + service.Origin.GetLeftPart(UriPartial.Authority) +
                    "','" + request.Challenge + "')";
                pendingPage = request;
                try { return await request.WaitAsync(view.CoreWebView2.ExecuteScriptAsync(script), 20000); }
                finally { pendingPage = null; }
            }
        }

        void LockEditing(bool locked)
        {
            // Disable the native controls, including any focused iframe and separate tool windows.
            view.Enabled = !locked;
            if (nativePanel != null) nativePanel.Enabled = !locked;
            foreach (StudioWindow popup in OwnedForms.OfType<StudioWindow>())
            {
                popup.Enabled = !locked;
                popup.LockEditing(locked);
            }
            UseWaitCursor = locked;
        }

        async void CloseAsync(CloseIntent intent)
        {
            string failure = "请等待工作台就绪，并核对当前服务和登录状态后重试。";
            try
            {
                if (closed || Failed) return;
                if ((hidden || WindowState == FormWindowState.Minimized) && !await BringBackAsync())
                    throw new InvalidOperationException();
                if (!ready || copying || documentId == null) throw new InvalidOperationException();
                var request = new CloseRequest(documentId, view.CoreWebView2.Source);
                VerifyPage(request);
                string path = Path.Combine(LocalService.Root, ".state", "desktop", "close-action");
                failure = "无法读取关窗设置。请检查程序目录的读取权限后重试。";
                string preference = ClosePreference.Read(path, intent);
                string choice = preference == "ask" ? AskClose() : preference;
                if (choice == null || closed) return;
                failure = "未能确认草稿保存和任务接管。请核对工作台中的草稿与任务后重试。";
                LockEditing(true);
                bool active = await ConfirmPage(request);
                VerifyPage(request);
                string action = ClosePreference.Resolve(choice, active);
                if (action == "exit" && (active || intent == CloseIntent.Exit))
                {
                    string warning = active ? "还有未结束的任务。" : "";
                    if (MessageBox.Show(this, warning + "退出将停止后续派发和回执核对，已交给 ComfyUI 的任务不会取消。继续退出？",
                        "退出后台服务", MessageBoxButtons.YesNo, MessageBoxIcon.Warning,
                        MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
                    VerifyPage(request);
                }
                failure = "无法保存关窗设置。请检查程序目录的写入权限后重试。";
                if (preference == "ask") ClosePreference.Remember(path, choice);
                if (action == "tray")
                {
                    UpdateVisibility(true);
                    Hide();
                    return;
                }
                failure = "后台服务未确认操作。请核对服务状态后重试。";
                if (action == "exit") await Task.Run((Action)service.Exit);
                else await Task.Run((Action)service.Detach);
                if (closed) return;
                quitting = true;
                Close();
            }
            catch (Exception ex)
            {
                if (!closed && !Failed)
                    MessageBox.Show(this, failure + "\n" + ex.GetType().Name, "保留工作台窗口",
                        MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            finally
            {
                closePending = false;
                if (!closed && !view.IsDisposed) LockEditing(false);
            }
        }

        [DllImport("user32.dll")]
        static extern bool IsIconic(IntPtr window);
        [DllImport("user32.dll")]
        static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32.dll")]
        static extern bool GetWindowRect(IntPtr window, out RECT rect);
        [StructLayout(LayoutKind.Sequential)]
        struct RECT { public int Left, Top, Right, Bottom; }

        [DllImport("user32.dll")]
        static extern bool ShowWindow(IntPtr window, int command);

        [DllImport("user32.dll")]
        static extern bool IsZoomed(IntPtr window);
        [DllImport("user32.dll")]
        static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, uint flags);
        bool customFrame, canDrag;

        // Keep WS_THICKFRAME, system shortcuts, snapping and the taskbar work area.
        // Only the trusted Studio page supplies its own caption and window controls.
        void Frame(bool enabled)
        {
            enabled = enabled && canDrag && !secondary && !Failed;
            if (customFrame == enabled || closed || !IsHandleCreated) return;
            customFrame = enabled;
            SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, 0x37); // FRAMECHANGED, no move/size/z/activate
            FramePadding();
        }

        void FramePadding()
        {
            int edge = customFrame && WindowState == FormWindowState.Normal ? Math.Max(4, DeviceDpi / 20) : 0;
            if (Padding.Left != edge) Padding = new Padding(edge);
        }

        protected override void WndProc(ref Message m)
        {
            if (customFrame && m.Msg == 0x83 && m.WParam != IntPtr.Zero) // WM_NCCALCSIZE
            {
                if (IsZoomed(m.HWnd))
                {
                    Rectangle area = Screen.FromHandle(m.HWnd).WorkingArea;
                    var rect = new RECT { Left = area.Left, Right = area.Right, Top = area.Top, Bottom = area.Bottom };
                    Marshal.StructureToPtr(rect, m.LParam, false);
                }
                m.Result = IntPtr.Zero;
                return;
            }
            if (customFrame && m.Msg == 0x84 && WindowState == FormWindowState.Normal)
            {
                Point p = PointToClient(Cursor.Position);
                int edge = Padding.Left;
                int x = p.X < edge ? -1 : p.X >= ClientSize.Width - edge ? 1 : 0;
                int y = p.Y < edge ? -1 : p.Y >= ClientSize.Height - edge ? 1 : 0;
                if (x != 0 || y != 0)
                {
                    m.Result = (IntPtr)(y == 0 ? (x < 0 ? 10 : 11) :
                        (y < 0 ? 12 : 15) + (x == 0 ? 0 : x < 0 ? 1 : 2));
                    return;
                }
                m.Result = (IntPtr)1;
                return;
            }
            base.WndProc(ref m);
        }

        public async Task<bool> BringBackAsync()
        {
            if (closed || !IsHandleCreated) return false;
            var target = previous;
            if (IsIconic(Handle)) ShowWindow(Handle, 9); // SW_RESTORE on our UI thread only.
            if (WindowState == FormWindowState.Minimized) WindowState = target;
            Show(); Activate(); BringToFront();
            UpdateVisibility();
            // Recheck on the UI thread after the native restore transition, not in a nested message loop.
            await Task.Delay(280, closing.Token);
            return IsRestoredOnScreen();
        }

        bool IsRestoredOnScreen()
        {
            if (closed || !IsHandleCreated || !Visible || WindowState == FormWindowState.Minimized || IsIconic(Handle)
                || !IsWindowVisible(Handle)) return false;
            RECT raw;
            if (!GetWindowRect(Handle, out raw)) return false;
            var bounds = new Rectangle(raw.Left, raw.Top, raw.Right - raw.Left, raw.Bottom - raw.Top);
            if (bounds.Width < 120 || bounds.Height < 120) return false;
            foreach (Screen screen in Screen.AllScreens)
                if (screen.WorkingArea.IntersectsWith(bounds)) return true;
            return false;
        }

        void UpdateVisibility(bool toTray = false)
        {
            if (closed || Failed || view.IsDisposed) return;
            bool minimized = toTray || !Visible || WindowState == FormWindowState.Minimized ||
                (Owner is StudioWindow && ((StudioWindow)Owner).hidden);
            hidden = minimized;
            if (hidden) pressId = armedId = null;
            // Hide controls before their parent. Once the parent is hidden, Visible
            // is false even for controls that haven't been suspended yet.
            foreach (StudioWindow popup in OwnedForms.OfType<StudioWindow>())
            {
                if (!hidden && popup.hiddenWithOwner)
                {
                    popup.hiddenWithOwner = false;
                    popup.Show();
                }
                popup.UpdateVisibility(toTray);
                if (toTray && popup.Visible)
                {
                    popup.hiddenWithOwner = true;
                    popup.Hide();
                }
            }
            if (nativePanel != null && nativePanel.Visible && minimized) nativePanel.Hide();
            if (nativeActive && !minimized && nativePanel != null) { nativePanel.Show(); return; }
            if (!ready) return;
            if (minimized)
            {
                if (view.Visible) { view.Hide(); SuspendView(); }
            }
            else if (!view.Visible) RestoreView();
        }

        async void SuspendView()
        {
            if (suspending) return;
            suspending = true;
            try { await view.CoreWebView2.TrySuspendAsync(); }
            catch (Exception) { } // Older runtimes can still throttle an invisible control.
            finally
            {
                suspending = false;
                // The user may have restored the window before suspension completed.
                if (!hidden && !nativeActive && !closed && !Failed && !view.IsDisposed) RestoreView();
            }
        }

        void RestoreView()
        {
            try { view.CoreWebView2.Resume(); } catch (Exception) { } // Showing also resumes natively.
            view.Show();
        }

        void Error(string message)
        {
            Frame(false);
            if (closed || Failed) return;
            CloseNative();
            Failed = true;
            if (!Visible) Show();
            state.Text = "Bridge Studio\n\n" + message + "\n\n请关闭此窗口后重试。";
            state.Visible = true;
            state.BringToFront();
            view.Visible = false;
        }

        public void ServerStopped()
        {
            if (closed || view.IsDisposed) return;
            if (pendingPage != null) pendingPage.Cancel();
            if (service.CleanExit) { quitting = true; Close(); return; }
            Show();
            Error("工作台后台已退出。");
            closing.Cancel();
            foreach (Form popup in OwnedForms) popup.Close();
            view.Dispose();
        }

        public async Task StartAsync()
        {
            try
            {
                await service.Start(closing.Token);
                closing.Token.ThrowIfCancellationRequested();
                var profile = Path.Combine(LocalService.Root, ".state", "desktop", "WebView2");
                bool software = Program.CpuOnly || File.Exists(Path.Combine(LocalService.Root, ".state", "desktop", "cpu-only"));
                var options = new CoreWebView2EnvironmentOptions();
                if (software)
                    options.AdditionalBrowserArguments = "--disable-gpu --disable-gpu-compositing --disable-accelerated-2d-canvas --disable-accelerated-video-decode";
                environment = await CoreWebView2Environment.CreateAsync(null, profile, options);
                closing.Token.ThrowIfCancellationRequested();
                await Prepare(environment);
                if (!closed && service.OwnsPort) view.CoreWebView2.Navigate(service.Origin.AbsoluteUri);
                else if (!closed) ServerStopped();
            }
            catch (OperationCanceledException) { }
            catch (WebView2RuntimeNotFoundException) { Error("需要 Microsoft Edge WebView2 运行时。请安装后重试。"); }
            catch (Exception ex)
            {
                if (service.Origin == null && (ex is InvalidOperationException || ex is TimeoutException)) Error(ex.Message);
                else Error("未能打开桌面工作台，请检查运行时和目录写入权限。\n" + ex.GetType().Name + " · " + ex.HResult.ToString("X8"));
            }
        }

        [DllImport("user32.dll")]
        static extern short GetAsyncKeyState(int key);
        [DllImport("user32.dll")]
        static extern IntPtr GetForegroundWindow();

        ulong navigation;
        string documentId, pressId, armedId;
        bool copying;
        readonly string pointerGuard = Guid.NewGuid().ToString("N");

        bool ShelfPage(string source)
        {
            if (secondary || !Internal(source)) return false;
            string path = new Uri(source).AbsolutePath;
            return path == "/" || path == "/index.html";
        }

        // Capture before any page script. A normal WebMessage (including one sent
        // via parent.chrome by a plugin) is not itself proof of a pointer event.
        string PointerGate()
        {
            return @"(() => {
                if (window !== top || location.origin !== '" + service.Origin.GetLeftPart(UriPartial.Authority) + @"' ||
                    !['/', '/index.html'].includes(location.pathname)) return;
                Object.defineProperty(window, 'bridgeNativeComfy', { value: true });
                const bridge = window.chrome.webview, emit = bridge.postMessage.bind(bridge);
                const closest = Function.call.bind(Element.prototype.closest);
                const within = (element, target) => target === element || !!element?.contains?.(target);
                const mediaButton = target => {
                    const media = closest(target, '[data-shelf-drag]');
                    const frame = media?.parentElement;
                    return /^(IMG|VIDEO)$/.test(media?.tagName || '') && within(media, target) &&
                        frame?.matches?.('button.ms-frame') === true;
                };
                const blocked = (target) => {
                    const control = closest(target, 'a,button,input,textarea,select,[contenteditable=true]');
                    return !!control && !mediaButton(target);
                };
                let doc = '', held = null;
                bridge.addEventListener('message', e => {
                    if (typeof e.data === 'string' && /^shelf-ready [0-9a-f]{32}$/.test(e.data)) doc = e.data.slice(12);
                });
                let hold = null;
                const cancelHold = () => {
                    if (hold) clearTimeout(hold.timer);
                    hold = null;
                };
                addEventListener('pointerdown', e => {
                    if (!doc || !e.isTrusted || e.pointerType !== 'mouse' || !e.isPrimary || e.button !== 0 ||
                        e.buttons !== 1 || !closest(e.target, '[data-shelf-drag]') || blocked(e.target)) return;
                    cancelHold();
                    held = e.pointerId;
                    const start = () => {
                        hold = null;
                        if (e.target.isConnected) emit('shelf-down " + pointerGuard + @" ' + doc);
                    };
                    if (!e.altKey && closest(e.target, '#shelfLightboxStage, .ms-selecting')) {
                        if (e.target.tagName === 'IMG')
                            hold = {x:e.clientX, y:e.clientY, timer:setTimeout(start, 450)};
                    } else start();
                }, true);
                addEventListener('pointermove', e => {
                    if (hold && e.isTrusted && held === e.pointerId &&
                        (!(e.buttons & 1) || Math.hypot(hold.x-e.clientX, hold.y-e.clientY) >= 5)) cancelHold();
                }, true);
                addEventListener('blur', cancelHold);
                bridge.addEventListener('message', e => {
                    if (e.data !== 'studio-frame' || !doc) return;
                    const bar = document.getElementById('studioWindow');
                    if (!bar) return;
                    document.documentElement.dataset.desktop = 'true';
                    const close = bar.querySelector('[data-caption=close]');
                    if (close) close.setAttribute('aria-label', close.title = '关闭主窗口');
                    bar.hidden = false;
                    emit('window-ready " + pointerGuard + @" ' + doc);
                });
                addEventListener('click', e => {
                    if (!doc) return;
                    const background = closest(e.target, 'button#studioBackground');
                    if (background || closest(e.target, '#studioExit')) {
                        e.preventDefault();
                        e.stopImmediatePropagation();
                        if (e.isTrusted) emit((background ? 'window-background' : 'window-exit') + ' " + pointerGuard + @" ' + doc);
                        return;
                    }
                    if (!e.isTrusted) return;
                    const button = closest(e.target, '#studioWindow button[data-caption]');
                    const caption = button?.dataset.caption;
                    if (caption === 'min' || caption === 'max' || caption === 'close')
                        emit('window-' + caption + ' " + pointerGuard + @" ' + doc);
                }, true);
                const release = e => {
                    if (e.isTrusted && held === e.pointerId) { cancelHold(); held = null; emit('shelf-up ' + doc); }
                };
                addEventListener('pointerup', release, true);
                addEventListener('pointercancel', release, true);
            })();";
        }

        bool Holding(string press)
        {
            return press != null && pressId == press && documentId != null && !closed && !Failed && !hidden &&
                !view.IsDisposed && view.Visible && GetForegroundWindow() == Handle &&
                (GetAsyncKeyState(1) & 0x8000) != 0 && ShelfPage(view.CoreWebView2.Source);
        }

        async Task TrackPress(string press, Point origin)
        {
            var clock = Stopwatch.StartNew();
            var limit = SystemInformation.DragSize;
            bool armed = false;
            try
            {
                while (clock.ElapsedMilliseconds < 60000 && Holding(press))
                {
                    var point = Cursor.Position;
                    if (!armed && (Math.Abs(point.X - origin.X) >= limit.Width ||
                                   Math.Abs(point.Y - origin.Y) >= limit.Height))
                    {
                        // A fresh per-press challenge is scoped to this navigation.
                        armed = true;
                        armedId = press;
                        view.CoreWebView2.PostWebMessageAsString("shelf-arm " + press);
                    }
                    await Task.Delay(15, closing.Token);
                }
            }
            finally { if (pressId == press) pressId = null; }
        }

        async Task<string> SessionTag()
        {
            var cookies = await view.CoreWebView2.CookieManager.GetCookiesAsync(service.Origin.AbsoluteUri);
            var session = cookies.Single(c => c.Name == "ab_token" && c.IsHttpOnly && c.Path == "/" &&
                c.Domain == service.Origin.Host);
            using (var sha = SHA256.Create())
                return BitConverter.ToString(sha.ComputeHash(Encoding.ASCII.GetBytes(session.Value)))
                    .Replace("-", "").ToLowerInvariant();
        }

        async void ShelfMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            try
            {
                if (closed || secondary || Failed || hidden || documentId == null || view.IsDisposed ||
                    !ShelfPage(e.Source) || e.Source != view.CoreWebView2.Source) return;
                string message = e.TryGetWebMessageAsString();
                if (closePending)
                {
                    if (pendingPage != null) pendingPage.Reply(documentId, e.Source, message);
                    return;
                }
                string proof = " " + pointerGuard + " " + documentId;
                bool background = message == "window-background" + proof;
                if (!nativeActive && (background || message == "window-exit" + proof))
                {
                    RequestClose(background ? CloseIntent.Background : CloseIntent.Exit);
                    return;
                }
                if (message == "shelf-up " + documentId) { pressId = null; return; }
                if (canDrag && !nativeActive && message != null && message.StartsWith("window-", StringComparison.Ordinal))
                {
                    if (message == "window-ready" + proof) Frame(true);
                    else if (message == "window-min" + proof) WindowState = FormWindowState.Minimized;
                    else if (message == "window-max" + proof) WindowState =
                        WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
                    else if (message == "window-close" + proof) RequestClose(CloseIntent.Window);
                    return;
                }
                if (copying) return;
                if (message == "shelf-down " + pointerGuard + " " + documentId)
                {
                    Point start = Cursor.Position;
                    if (!view.RectangleToScreen(view.ClientRectangle).Contains(start)) return;
                    pressId = Guid.NewGuid().ToString("N");
                    await TrackPress(pressId, start);
                    return;
                }
                string press = pressId;
                if (!Holding(press) || armedId != press || message == null || message.Length != 108 ||
                    !message.StartsWith("shelf-copy " + press + " ", StringComparison.Ordinal)) return;
                string ticket = message.Substring(44);
                if (!System.Text.RegularExpressions.Regex.IsMatch(ticket, @"\A[0-9a-f]{64}\z")) return;
                // Only TrackPress publishes the unpredictable press ID, after the OS threshold.
                armedId = null;
                BeginInvoke((Action)(() => StartCopy(press, ticket)));
            }
            catch (Exception) { } // malformed message, closing, or navigation
        }

        async void StartCopy(string press, string ticket)
        {
            if (closePending || copying || !Holding(press)) return;
            copying = true;
            string doc = documentId;
            try
            {
                string tag = await SessionTag();
                if (!Holding(press) || doc != documentId) return;
                using (var batch = await Task.Run(() => service.RedeemCopy(ticket, doc, tag)))
                {
                    if (!Holding(press) || doc != documentId || tag != await SessionTag() ||
                        !service.OwnsPort || !Holding(press) || doc != documentId) return;
                    // DoDragDrop pumps messages. Do not call it synchronously inside WebMessageReceived.
                    pressId = null;
                    var data = new DataObject();
                    data.SetData(DataFormats.FileDrop, false, batch.Paths);
                    QueryContinueDragEventHandler guard = (sender, args) => {
                        if (closed || Failed || hidden || documentId != doc) args.Action = DragAction.Cancel;
                    };
                    QueryContinueDrag += guard;
                    try { DoDragDrop(data, DragDropEffects.Copy); }
                    finally { QueryContinueDrag -= guard; }
                }
            }
            catch (Exception)
            {
                if (!closed && !Failed && !view.IsDisposed && doc == documentId)
                    try { view.CoreWebView2.PostWebMessageAsString("shelf-failed " + press); }
                    catch (InvalidOperationException) { }
            }
            finally { copying = false; pressId = null; }
        }

        async Task Prepare(CoreWebView2Environment env)
        {
            environment = env;
            await view.EnsureCoreWebView2Async(env);
            closing.Token.ThrowIfCancellationRequested();
            var core = view.CoreWebView2;
            view.AllowExternalDrop = true;
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.IsWebMessageEnabled = false;
            if (!secondary)
            {
                try { core.Settings.IsNonClientRegionSupportEnabled = true; canDrag = true; }
                catch (NotImplementedException) { canDrag = false; }
                core.Settings.IsWebMessageEnabled = true;
                core.WebMessageReceived += ShelfMessage;
                await core.AddScriptToExecuteOnDocumentCreatedAsync(PointerGate());
                closing.Token.ThrowIfCancellationRequested();
            }
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsGeneralAutofillEnabled = false;
            core.Settings.IsPasswordAutosaveEnabled = false;
            core.Settings.IsSwipeNavigationEnabled = false;
            core.Settings.AreDevToolsEnabled = false;
            core.NewWindowRequested += NewWindow;
            core.WindowCloseRequested += delegate { if (secondary && !closed) BeginInvoke((Action)Close); };
            core.NavigationStarting += (s, e) => {
                if (closePending && documentId != null) { e.Cancel = true; return; }
                if (secondary && e.Uri == "about:blank") return;
                if (!Internal(e.Uri)) { e.Cancel = true; if (e.IsUserInitiated) OfferExternal(e.Uri); return; }
                CloseNative();
                if (!ShelfPage(e.Uri)) Frame(false);
                navigation = e.NavigationId;
                documentId = pressId = armedId = null;
                try { if (service.OwnsPort) return; } catch (InvalidOperationException) { }
                e.Cancel = true;
                if (!closed) BeginInvoke((Action)ServerStopped);
            };
            core.SourceChanged += (s,e) => {
                if (pendingPage != null && core.Source != pendingPage.Source) pendingPage.Cancel();
                if (!ShelfPage(core.Source)) documentId = pressId = armedId = null;
            };
            core.NavigationCompleted += (s,e) => {
                if (closed || Failed) return;
                if (!e.IsSuccess)
                {
                    if (!ready && e.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled)
                        Error("工作台页面加载失败：" + e.WebErrorStatus);
                    return;
                }
                if (navigation == e.NavigationId && ShelfPage(core.Source))
                {
                    documentId = Guid.NewGuid().ToString("N");
                    core.PostWebMessageAsString("shelf-ready " + documentId);
                    if (canDrag) core.PostWebMessageAsString("studio-frame");
                }
                ready = true;
                state.Hide(); view.BringToFront(); UpdateVisibility();
                if (!hidden) view.Focus();
            };
            core.ProcessFailed += (s,e) => {
                if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited ||
                    e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited)
                    Error("窗口渲染进程已退出。");
            };
        }

        bool Internal(string url)
        {
            Uri u;
            return Uri.TryCreate(url, UriKind.Absolute, out u) && u.Scheme == "http" &&
                u.Host == service.Origin.Host && u.Port == service.Origin.Port && u.UserInfo.Length == 0;
        }

        void OfferExternal(string url)
        {
            Uri u;
            if (!Uri.TryCreate(url, UriKind.Absolute, out u) || (u.Scheme != "https" && u.Scheme != "http") ||
                u.UserInfo.Length != 0 || string.IsNullOrEmpty(u.Host) || closed) return;
            // Defer the modal prompt until after the WebView event callback returns.
            BeginInvoke((Action)delegate {
                if (closed || MessageBox.Show(this, "是否用默认浏览器打开外部页面？\n" + u.GetLeftPart(UriPartial.Authority),
                        "Bridge Studio", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
                try { Process.Start(new ProcessStartInfo(u.AbsoluteUri) { UseShellExecute = true }); }
                catch (Exception) { MessageBox.Show(this, "未能打开外部链接。", "Bridge Studio"); }
            });
        }

        Panel nativePanel;
        WebView2 nativeView;
        Label nativeStatus;
        Uri nativeTarget;
        bool nativeActive;
        int nativeRequest;

        // Only the host resolves the target. No URL is accepted from a plugin or a window message.
        static Uri LocalComfy(string text, int studioPort)
        {
            Uri target;
            if (!Uri.TryCreate(text, UriKind.Absolute, out target) ||
                (target.Scheme != "http" && target.Scheme != "https") ||
                !target.IsLoopback || target.Port == studioPort || target.Port < 1 ||
                target.UserInfo.Length != 0 || target.PathAndQuery != "/" || target.Fragment.Length != 0)
                return null;
            return target;
        }

        static bool SameComfyOrigin(string url, Uri target)
        {
            Uri u;
            return Uri.TryCreate(url, UriKind.Absolute, out u) && u.Scheme == target.Scheme &&
                u.Host == target.Host && u.Port == target.Port && u.UserInfo.Length == 0;
        }

        async Task<Uri> ResolveNative(int requestId)
        {
            var cookies = await view.CoreWebView2.CookieManager.GetCookiesAsync(service.Origin.AbsoluteUri);
            var session = cookies.Single(c => c.Name == "ab_token" && c.IsHttpOnly && c.Path == "/" &&
                c.Domain == service.Origin.Host);
            if (requestId != nativeRequest || !service.OwnsPort) throw new OperationCanceledException();
            var request = (HttpWebRequest)WebRequest.Create(new Uri(service.Origin, "api/webui/desktop"));
            request.Proxy = null;
            request.AllowAutoRedirect = false;
            request.CookieContainer = new CookieContainer();
            request.CookieContainer.Add(service.Origin, new Cookie(session.Name, session.Value, "/"));
            using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(closing.Token))
            using (timeout.Token.Register(request.Abort))
            {
                timeout.CancelAfter(5000);
                using (var response = (HttpWebResponse)await request.GetResponseAsync())
                {
                    if (response.StatusCode != HttpStatusCode.OK || response.ContentLength < 1 ||
                        response.ContentLength > 512 || !response.ContentType.StartsWith("text/plain"))
                        throw new InvalidDataException();
                    using (var reader = new StreamReader(response.GetResponseStream()))
                    {
                        Uri target = LocalComfy(await reader.ReadToEndAsync(), service.Origin.Port);
                        if (target == null || !service.OwnsPort) throw new InvalidDataException();
                        return target;
                    }
                }
            }
        }

        void CloseNative()
        {
            nativeRequest++;
            nativeActive = false;
            if (nativePanel != null) nativePanel.Dispose();
            nativePanel = null;
            nativeView = null;
            nativeTarget = null;
            nativeStatus = null;
        }

        void BackToStudio(bool close)
        {
            nativeRequest++;
            nativeActive = false;
            if (nativePanel != null) nativePanel.Hide();
            if (close || nativeTarget == null) CloseNative();
            if (!closed && !Failed && !hidden) { Frame(documentId != null); RestoreView(); view.Focus(); }
        }

        void CreateNativePanel()
        {
            nativePanel = new Panel { Dock = DockStyle.Fill, BackColor = BackColor };
            var bar = new ToolStrip { GripStyle = ToolStripGripStyle.Hidden, Dock = DockStyle.Top };
            bar.Items.Add("← 工作台", null, delegate { BackToStudio(false); });
            bar.Items.Add(new ToolStripSeparator());
            bar.Items.Add("ComfyUI · 重新检测", null, delegate { OpenNative(); });
            bar.Items.Add("启动日志", null, delegate {
                BackToStudio(false);
                view.CoreWebView2.ExecuteScriptAsync("window.agentBridgePanels?.open('webui')");
            });
            bar.Items.Add("浏览器打开", null, delegate {
                if (nativeTarget != null) OfferExternal(nativeTarget.AbsoluteUri);
            });
            bar.Items.Add("关闭页签", null, delegate { BackToStudio(true); });
            nativeStatus = new Label { Dock = DockStyle.Fill, ForeColor = Color.White,
                TextAlign = ContentAlignment.MiddleCenter, Font = state.Font };
            nativePanel.Controls.Add(nativeStatus);
            nativePanel.Controls.Add(bar);
            Controls.Add(nativePanel);
        }

        async void OpenNative()
        {
            if (closed || Failed || hidden || secondary || closePending || !ShelfPage(view.CoreWebView2.Source)) return;
            int id = ++nativeRequest;
            try
            {
                if (nativePanel == null) CreateNativePanel();
                nativeActive = true;
                Frame(false);
                view.Hide();
                nativePanel.Show();
                nativePanel.BringToFront();
                nativeStatus.Show();
                if (nativeView != null) nativeView.Hide();
                Uri target = null;
                for (int attempt = 1; attempt <= 15; attempt++)
                {
                    nativeStatus.Text = "正在等待本机 ComfyUI 就绪…  " + attempt + "/15\n\n未启动时，请先返回工作台启动 ComfyUI。";
                    try { target = await ResolveNative(id); }
                    catch (WebException ex)
                    {
                        using (var response = ex.Response as HttpWebResponse)
                        {
                            if (response == null || response.StatusCode != HttpStatusCode.ServiceUnavailable) throw;
                        }
                    }
                    if (id != nativeRequest) return;
                    if (target != null) break;
                    if (attempt < 15) await Task.Delay(2000, closing.Token);
                    if (id != nativeRequest) return;
                }
                if (target == null) { nativeStatus.Text = "ComfyUI 尚未就绪。请查看启动日志，再点击重新检测。"; return; }
                if (nativeView != null && target == nativeTarget)
                {
                    nativeStatus.Hide(); nativeView.Show(); nativeView.Focus();
                    return;
                }
                if (nativeView != null) nativeView.Dispose();
                nativeTarget = null;
                var tab = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = BackColor };
                nativeView = tab;
                nativePanel.Controls.Add(tab);
                tab.BringToFront();
                var options = environment.CreateCoreWebView2ControllerOptions();
                options.ProfileName = "ComfyUI-" + target.Port;
                await tab.EnsureCoreWebView2Async(environment, options);
                if (id != nativeRequest || tab.IsDisposed) return;
                var core = tab.CoreWebView2;
                core.Settings.AreHostObjectsAllowed = false;
                core.Settings.IsWebMessageEnabled = false;
                core.Settings.AreDevToolsEnabled = false;
                core.Settings.IsGeneralAutofillEnabled = false;
                core.Settings.IsPasswordAutosaveEnabled = false;
                core.PermissionRequested += (s, e) => { e.State = CoreWebView2PermissionState.Deny; };
                core.NavigationStarting += (s, e) => {
                    if (SameComfyOrigin(e.Uri, target)) return;
                    e.Cancel = true;
                    if (e.IsUserInitiated) OfferExternal(e.Uri);
                };
                core.NewWindowRequested += (s, e) => {
                    e.Handled = true;
                    if (e.IsUserInitiated) OfferExternal(e.Uri);
                };
                core.NavigationCompleted += (s, e) => {
                    if (nativeView != tab || e.IsSuccess || e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
                    nativeTarget = null;
                    tab.Hide(); nativeStatus.Show();
                    nativeStatus.Text = "ComfyUI 页面加载失败：" + e.WebErrorStatus + "。请重新检测。";
                };
                core.ProcessFailed += (s, e) => {
                    if (nativeView != tab) return;
                    nativeTarget = null;
                    tab.Hide(); nativeStatus.Show();
                    nativeStatus.Text = "ComfyUI 页面进程异常，请重新检测。";
                };
                nativeTarget = target;
                nativeStatus.Hide();
                core.Navigate(target.AbsoluteUri);
                tab.Focus();
            }
            catch (Exception)
            {
                if (id != nativeRequest || closed || nativeStatus == null) return;
                if (nativeView != null) nativeView.Hide();
                nativeStatus.Show();
                nativeStatus.Text = "无法打开原生页签。请在启动日志页核对本机实例、连接和管理员状态，或用浏览器打开。";
            }
        }

        async void NewWindow(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            e.Handled = true;
            if (closed || closePending || !e.IsUserInitiated) return;
            if (!secondary && e.Uri == new Uri(service.Origin, "plugin/webui/#desktop").AbsoluteUri &&
                ShelfPage(view.CoreWebView2.Source) && !hidden && !Failed)
            {
                BeginInvoke((Action)OpenNative);
                return;
            }
            if (!Internal(e.Uri) && e.Uri != "about:blank") { OfferExternal(e.Uri); return; }
            var deferral = e.GetDeferral();
            StudioWindow popup = null;
            try
            {
                popup = new StudioWindow(service, true);
                popup.Show(this);
                await popup.Prepare(environment);
                if (!closed && !popup.closed) e.NewWindow = popup.view.CoreWebView2;
            }
            catch (Exception) { if (popup != null && !popup.closed) popup.Error("插件窗口未能打开。"); }
            finally { deferral.Complete(); }
        }
    }
}
