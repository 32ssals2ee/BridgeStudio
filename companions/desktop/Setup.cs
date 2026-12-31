using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.Versioning;
using System.Threading.Tasks;
using System.Windows.Forms;

[assembly: TargetFramework(".NETFramework,Version=v4.8")]
[assembly: AssemblyTitle("MIMI Studio Setup")]
[assembly: AssemblyProduct(BridgeRemoval.Registration.Product)]
[assembly: AssemblyCompany("LeafOwO")]
namespace BridgeRemoval
{
    sealed class Setup : Form
    {
        const string Title = Registration.Product + " 安装程序";
        readonly TextBox folder = new TextBox { ReadOnly = true, BackColor = Color.White };
        readonly Button browse = new Button { Text = "选择目录…" };
        readonly Button install = new Button { ForeColor = Color.White, BackColor = Color.FromArgb(45, 82, 177),
                                               FlatStyle = FlatStyle.Flat };
        readonly Button close = new Button { Text = "取消", DialogResult = DialogResult.Cancel };
        readonly Label status = new Label();
        readonly ProgressBar progress = new ProgressBar { Style = ProgressBarStyle.Marquee, Visible = false };
        readonly SetupPlan plan;
        bool busy, complete, selected;

        [STAThread]
        static int Main(string[] args)
        {
            try
            {
                if (args.Length != 0)
                {
                    if (args.Length != 1 || args[0] != "--verify") return 2;
                    new SetupPlan();
                    return 0;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new Setup(new SetupPlan()));
                return 0;
            }
            catch (Exception ex)
            {
                if (args.Length == 0) MessageBox.Show(ex.Message, Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return 1;
            }
        }

        Setup(SetupPlan package)
        {
            plan = package;
            Text = Title;
            Font = new Font("Microsoft YaHei UI", 9.5f);
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            ClientSize = new Size(598, 360);
            AutoScaleMode = AutoScaleMode.Dpi;
            string exe = Assembly.GetExecutingAssembly().Location;
            Icon = Icon.ExtractAssociatedIcon(exe);
            var banner = new Panel { BackColor = Color.FromArgb(22, 32, 58) };
            banner.SetBounds(0, 0, 598, 90);
            var logo = new PictureBox { Image = new Icon(Icon, 48, 48).ToBitmap(), SizeMode = PictureBoxSizeMode.Zoom };
            logo.SetBounds(23, 20, 50, 50);
            var title = new Label { Text = Registration.Product, ForeColor = Color.White,
                                    Font = new Font("Segoe UI", 20, FontStyle.Bold), AutoSize = true, Left = 85, Top = 11 };
            var version = new Label { Text = "Windows x64    /    v" + package.Version,
                ForeColor = Color.FromArgb(119, 225, 206), AutoSize = true, Left = 90, Top = 53 };
            banner.Controls.AddRange(new Control[] { logo, title, version });
            var caption = new Label { Text = "安装位置", AutoSize = true, Left = 25, Top = 110 };
            folder.SetBounds(28, 138, 420, 30);
            browse.SetBounds(460, 135, 110, 32);
            status.SetBounds(25, 185, 552, 82);
            progress.SetBounds(28, 270, 542, 6);
            install.SetBounds(413, 296, 157, 40);
            close.SetBounds(301, 296, 100, 40);
            Controls.AddRange(new Control[] { banner, caption, folder, browse, status, progress, close, install });
            SelectFolder(Registration.DefaultFolder(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)));
            browse.Enabled = !Registration.Owns(folder.Text);
            browse.Click += delegate {
                using (var dialog = new FolderBrowserDialog { Description = "选择空目录，或已备份的便携副本",
                                                              SelectedPath = folder.Text })
                    if (dialog.ShowDialog(this) == DialogResult.OK)
                    {
                        selected = true;
                        SelectFolder(dialog.SelectedPath);
                    }
            };
            install.Click += Install;
            FormClosing += delegate(object sender, FormClosingEventArgs e) { e.Cancel = busy; };
            CancelButton = close;
        }

        void SelectFolder(string root)
        {
            folder.Text = root;
            bool existing = File.Exists(Path.Combine(root, "MANIFEST.json"));
            install.Text = existing ? "升级或修复" : "立即安装";
            status.Text = (existing ? "将核对原版清单。请先备份资料，并从托盘退出后台服务。" :
                "仅为当前用户安装。与 Bridge Studio 并存时，请使用独立空目录。") +
                "\r\n保留配置、工作流、素材和个人插件。可从 Windows「已安装的应用」卸载。";
        }

        async void Install(object sender, EventArgs args)
        {
            string root = folder.Text;
            if (complete)
            {
                Process.Start(new ProcessStartInfo(root) { UseShellExecute = true });
                return;
            }
            bool convertPortable = selected && File.Exists(Path.Combine(root, "MANIFEST.json"));
            if (convertPortable && MessageBox.Show(this,
                "将在此目录替换便携版程序并沿用其配置和资料。要保留原版，请取消并选择空目录。\r\n\r\n" + root +
                "\r\n\r\n已备份并确认转换为 MIMI Studio 安装版？", Title, MessageBoxButtons.YesNo,
                MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            bool choose = browse.Enabled;
            busy = progress.Visible = true;
            close.Enabled = browse.Enabled = install.Enabled = false;
            try
            {
                var updates = new Progress<string>(text => status.Text = text);
                string warning = await Task.Run(() => plan.Install(root, ((IProgress<string>)updates).Report, convertPortable));
                complete = true;
                status.Text = "安装完成。可从开始菜单的 MIMI Studio 或目录中的 Bridge Studio.exe 启动。" +
                              "\r\n桌面窗口需要 WebView2，也可以双击「启动面板.cmd」使用浏览器。";
                close.Text = "完成";
                install.Text = "打开安装目录";
                if (warning.Length > 0) MessageBox.Show(this, warning, Title, MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            catch (Exception ex)
            {
                status.Text = "安装未完成。请保留原目录，排除问题后使用同一安装包重试。";
                MessageBox.Show(this, ex.Message, Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            finally
            {
                busy = progress.Visible = false;
                install.Enabled = close.Enabled = true;
                browse.Enabled = choose && !complete;
            }
        }
    }
}
