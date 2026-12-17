using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Threading;
using System.Windows.Forms;

namespace AgentBeaconTray
{
    internal static class TrayLog
    {
        public static void Write(string message)
        {
            try
            {
                string dir = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "logs");
                Directory.CreateDirectory(dir);
                string file = Path.Combine(dir, "tray.log");
                FileInfo info = new FileInfo(file);
                if (info.Exists && info.Length > 1048576)
                {
                    string old = file + ".old";
                    if (File.Exists(old)) File.Delete(old);
                    File.Move(file, old);
                }
                string line = string.Format("{0:yyyy-MM-dd HH:mm:ss} {1}\r\n", DateTime.Now, message);
                File.AppendAllText(file, line, System.Text.Encoding.UTF8);
            }
            catch
            {
                // Logging must never take the tray down.
            }
        }
    }

    internal static class AutoStart
    {
        public const string TaskName = "AgentBeaconTray";

        public static bool IsEnabled()
        {
            try
            {
                ProcessStartInfo info = new ProcessStartInfo();
                info.FileName = "schtasks.exe";
                info.Arguments = "/Query /TN \"" + TaskName + "\"";
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                info.RedirectStandardOutput = true;
                info.RedirectStandardError = true;
                using (Process process = Process.Start(info))
                {
                    if (process == null) return false;
                    process.StandardOutput.ReadToEnd();
                    process.StandardError.ReadToEnd();
                    if (!process.WaitForExit(4000))
                    {
                        try { process.Kill(); } catch { }
                        return false;
                    }
                    return process.ExitCode == 0;
                }
            }
            catch
            {
                return false;
            }
        }

        public static void Set(bool enabled)
        {
            string script = Path.Combine(
                Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "scripts"),
                "install-autostart.ps1");
            if (!File.Exists(script))
            {
                throw new FileNotFoundException("找不到自启动脚本：" + script);
            }

            ProcessStartInfo info = new ProcessStartInfo();
            info.FileName = "powershell.exe";
            info.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"" + script + "\"" +
                (enabled ? "" : " -Disable");
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.WindowStyle = ProcessWindowStyle.Hidden;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            using (Process process = Process.Start(info))
            {
                if (process == null) throw new InvalidOperationException("无法启动自启动脚本。");
                string output = process.StandardOutput.ReadToEnd();
                string error = process.StandardError.ReadToEnd();
                if (!process.WaitForExit(20000))
                {
                    try { process.Kill(); } catch { }
                    throw new InvalidOperationException("自启动脚本执行超时。");
                }
                if (process.ExitCode != 0)
                {
                    string details = (error + " " + output).Trim();
                    if (details.Length == 0) details = "退出码 " + process.ExitCode;
                    throw new InvalidOperationException(details);
                }
            }
        }
    }

    internal sealed class TrayContext : ApplicationContext
    {
        private const int HealthIntervalMs = 3000;
        private const int RestartDelaySeconds = 15;

        private readonly string baseDir;
        private readonly string stopScript;
        private readonly string logDir;
        private readonly object serverLogLock = new object();
        private Process serverProcess;

        private readonly NotifyIcon notifyIcon;
        private readonly ContextMenuStrip menu;
        private readonly ToolStripMenuItem statusItem;
        private readonly ToolStripMenuItem autostartItem;
        private readonly System.Windows.Forms.Timer timer;
        private readonly Icon iconOn;
        private readonly Icon iconOff;

        private bool healthy;
        private bool exiting;
        private DateTime lastStartAttempt = DateTime.UtcNow.AddMinutes(-1);

        public TrayContext()
        {
            baseDir = AppDomain.CurrentDomain.BaseDirectory;
            stopScript = Path.Combine(Path.Combine(baseDir, "scripts"), "stop-server.ps1");
            logDir = Path.Combine(baseDir, "logs");

            iconOn = LoadIcon("agent-beacon.ico");
            iconOff = LoadIcon("agent-beacon-off.ico");

            statusItem = new ToolStripMenuItem("状态：启动中…");
            statusItem.Enabled = false;

            ToolStripMenuItem openItem = new ToolStripMenuItem("打开控制台");
            openItem.Click += delegate { OpenDashboard(); };

            ToolStripMenuItem logsItem = new ToolStripMenuItem("打开日志文件夹");
            logsItem.Click += delegate { OpenLogs(); };

            ToolStripMenuItem restartItem = new ToolStripMenuItem("重启监控服务");
            restartItem.Click += delegate { RestartService(); };

            autostartItem = new ToolStripMenuItem("开机自启动");
            autostartItem.Checked = AutoStart.IsEnabled();
            autostartItem.Click += delegate { ToggleAutoStart(); };

            ToolStripMenuItem exitItem = new ToolStripMenuItem("退出（停止监控）");
            exitItem.Click += delegate { ExitRequested(); };

            menu = new ContextMenuStrip();
            menu.Items.Add(statusItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(openItem);
            menu.Items.Add(logsItem);
            menu.Items.Add(restartItem);
            menu.Items.Add(autostartItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);
            menu.Opening += delegate
            {
                autostartItem.Checked = AutoStart.IsEnabled();
                RefreshUi();
            };

            notifyIcon = new NotifyIcon();
            notifyIcon.Icon = iconOff;
            notifyIcon.Text = "Agent Beacon · 正在启动…";
            notifyIcon.ContextMenuStrip = menu;
            notifyIcon.Visible = true;
            notifyIcon.DoubleClick += delegate { OpenDashboard(); };

            timer = new System.Windows.Forms.Timer();
            timer.Interval = HealthIntervalMs;
            timer.Tick += delegate { CheckNow(); };

            TrayLog.Write("tray started, exe=" + Application.ExecutablePath);
            timer.Start();
            CheckNow();
        }

        private static Icon LoadIcon(string fileName)
        {
            try
            {
                return new Icon(Path.Combine(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "tray"), fileName));
            }
            catch
            {
                return SystemIcons.Application;
            }
        }

        private bool IsServerHealthy()
        {
            try
            {
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:8787/api/health");
                request.Timeout = 1200;
                request.ReadWriteTimeout = 1200;
                request.Proxy = null;
                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                {
                    if (response.StatusCode != HttpStatusCode.OK) return false;
                    using (StreamReader reader = new StreamReader(response.GetResponseStream()))
                    {
                        string body = reader.ReadToEnd();
                        return body.IndexOf("\"ok\":true", StringComparison.OrdinalIgnoreCase) >= 0;
                    }
                }
            }
            catch
            {
                return false;
            }
        }

        private void CheckNow()
        {
            if (exiting) return;

            bool ok = IsServerHealthy();
            if (ok != healthy)
            {
                healthy = ok;
                TrayLog.Write(healthy ? "server healthy" : "server unavailable");
            }

            if (!healthy && (DateTime.UtcNow - lastStartAttempt).TotalSeconds >= RestartDelaySeconds)
            {
                StartServer();
            }
            RefreshUi();
        }

        private void StartServer()
        {
            lastStartAttempt = DateTime.UtcNow;
            TrayLog.Write("starting server");
            try
            {
                if (serverProcess != null && !serverProcess.HasExited)
                {
                    TrayLog.Write("server process still running, waiting for health");
                    RefreshUi();
                    return;
                }

                string node = FindNode();
                if (node == null)
                {
                    TrayLog.Write("start server failed: Node.js 22.5 or newer was not found");
                    RefreshUi();
                    return;
                }

                string serverScript = Path.Combine(Path.Combine(baseDir, "server"), "index.js");
                if (!File.Exists(serverScript))
                {
                    TrayLog.Write("start server failed: missing " + serverScript);
                    RefreshUi();
                    return;
                }

                Directory.CreateDirectory(logDir);
                ProcessStartInfo info = new ProcessStartInfo();
                info.FileName = node;
                info.Arguments = "\"" + serverScript + "\"";
                info.WorkingDirectory = baseDir;
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                info.WindowStyle = ProcessWindowStyle.Hidden;
                info.RedirectStandardOutput = true;
                info.RedirectStandardError = true;

                Process process = new Process();
                process.StartInfo = info;
                process.EnableRaisingEvents = true;
                process.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e)
                {
                    if (e.Data != null) AppendServerLog("server.out.log", e.Data);
                };
                process.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e)
                {
                    if (e.Data != null) AppendServerLog("server.err.log", e.Data);
                };
                process.Exited += delegate(object sender, EventArgs e)
                {
                    TrayLog.Write("server process exited");
                };

                if (!process.Start())
                {
                    TrayLog.Write("start server failed: process did not start");
                    RefreshUi();
                    return;
                }
                serverProcess = process;
                process.BeginOutputReadLine();
                process.BeginErrorReadLine();
                TrayLog.Write("server started with " + node + ", pid=" + process.Id);
            }
            catch (Exception ex)
            {
                TrayLog.Write("start server failed: " + ex.Message);
            }
            RefreshUi();
        }

        private static string SafeNodeCandidate(string root, string relative)
        {
            if (String.IsNullOrEmpty(root)) return null;
            try
            {
                return Path.Combine(root, relative);
            }
            catch
            {
                return null;
            }
        }

        private string FindNode()
        {
            string[] candidates = new string[]
            {
                Environment.GetEnvironmentVariable("AGENT_BEACON_NODE"),
                SafeNodeCandidate(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"nodejs\node.exe"),
                SafeNodeCandidate(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"nodejs\node.exe"),
                SafeNodeCandidate(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Programs\nodejs\node.exe"),
                @"E:\Nodejs\node.exe"
            };
            for (int i = 0; i < candidates.Length; i++)
            {
                if (!String.IsNullOrEmpty(candidates[i]) && File.Exists(candidates[i])) return candidates[i];
            }

            string path = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] dirs = path.Split(';');
            for (int i = 0; i < dirs.Length; i++)
            {
                string dir = dirs[i].Trim().Trim('"');
                if (dir.Length == 0) continue;
                string candidate;
                try
                {
                    candidate = Path.Combine(dir, "node.exe");
                }
                catch
                {
                    continue;
                }
                if (!File.Exists(candidate)) continue;
                string lower = candidate.ToLowerInvariant();
                if (lower.Contains("doubao") || lower.Contains("sandbox_runtime") ||
                    lower.Contains("lobsterai") || lower.Contains(@"\cowork\")) continue;
                return candidate;
            }
            return null;
        }

        private void AppendServerLog(string fileName, string line)
        {
            try
            {
                lock (serverLogLock)
                {
                    File.AppendAllText(
                        Path.Combine(logDir, fileName),
                        line + "\r\n",
                        System.Text.Encoding.UTF8);
                }
            }
            catch
            {
                // Logging must never take the tray down.
            }
        }

        private void RefreshUi()
        {
            string state;
            string iconText;
            if (healthy)
            {
                state = "运行中，正在监控智能体";
                iconText = "Agent Beacon · 正在监控";
                notifyIcon.Icon = iconOn;
            }
            else if ((DateTime.UtcNow - lastStartAttempt).TotalSeconds < 20)
            {
                state = "正在启动服务…";
                iconText = "Agent Beacon · 正在启动…";
                notifyIcon.Icon = iconOff;
            }
            else
            {
                state = "服务未运行";
                iconText = "Agent Beacon · 服务未运行";
                notifyIcon.Icon = iconOff;
            }
            statusItem.Text = "状态：" + state;
            notifyIcon.Text = iconText;
        }

        private void ToggleAutoStart()
        {
            bool enable = !AutoStart.IsEnabled();
            try
            {
                AutoStart.Set(enable);
                autostartItem.Checked = AutoStart.IsEnabled();
                TrayLog.Write(enable ? "autostart enabled" : "autostart disabled");
                notifyIcon.ShowBalloonTip(
                    2500,
                    "Agent Beacon",
                    enable ? "已设置为登录 Windows 后自动启动。" : "已关闭开机自启动。",
                    ToolTipIcon.Info);
            }
            catch (Exception ex)
            {
                TrayLog.Write("change autostart failed: " + ex.Message);
                MessageBox.Show(
                    "无法修改开机自启动设置：" + ex.Message +
                    "\r\n\r\n可以改用项目根目录下的 install-autostart.cmd（设置）或 uninstall-autostart.cmd（取消）来完成。",
                    "Agent Beacon",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
            }
        }

        private void RestartService()
        {
            TrayLog.Write("restart requested");
            try
            {
                RunPowerShell(stopScript, true);
            }
            catch (Exception ex)
            {
                TrayLog.Write("stop server failed: " + ex.Message);
            }
            healthy = false;
            lastStartAttempt = DateTime.UtcNow.AddMinutes(-1);
            StartServer();
        }

        private void OpenDashboard()
        {
            try
            {
                Process.Start("http://127.0.0.1:8787/");
            }
            catch (Exception ex)
            {
                TrayLog.Write("open dashboard failed: " + ex.Message);
            }
        }

        private void OpenLogs()
        {
            try
            {
                Directory.CreateDirectory(logDir);
                Process.Start("explorer.exe", "\"" + logDir + "\"");
            }
            catch (Exception ex)
            {
                TrayLog.Write("open logs failed: " + ex.Message);
            }
        }

        private void RunPowerShell(string scriptPath, bool wait)
        {
            ProcessStartInfo info = new ProcessStartInfo();
            info.FileName = "powershell.exe";
            info.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"" + scriptPath + "\"";
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.WindowStyle = ProcessWindowStyle.Hidden;
            info.WorkingDirectory = baseDir;
            Process process = Process.Start(info);
            if (process == null) return;
            using (process)
            {
                if (wait)
                {
                    if (!process.WaitForExit(10000))
                    {
                        try { process.Kill(); } catch { }
                    }
                }
            }
        }

        private void ExitRequested()
        {
            if (exiting) return;
            DialogResult answer = MessageBox.Show(
                "退出后将停止本机监控服务，手机不会继续收到智能体提醒。\r\n\r\n确定退出吗？",
                "Agent Beacon",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question);
            if (answer != DialogResult.Yes) return;

            exiting = true;
            timer.Stop();
            TrayLog.Write("exit requested");
            try
            {
                RunPowerShell(stopScript, true);
            }
            catch (Exception ex)
            {
                TrayLog.Write("stop server on exit failed: " + ex.Message);
            }
            notifyIcon.Visible = false;
            notifyIcon.Dispose();
            menu.Dispose();
            ExitThread();
        }
    }

    internal static class Program
    {
        private const string MutexName = @"Local\AgentBeaconTray.SingleInstance";

        [STAThread]
        private static int Main(string[] args)
        {
            if (args.Length > 0)
            {
                try
                {
                    if (args[0] == "--install-autostart")
                    {
                        AutoStart.Set(true);
                        return 0;
                    }
                    if (args[0] == "--remove-autostart")
                    {
                        AutoStart.Set(false);
                        return 0;
                    }
                }
                catch (Exception ex)
                {
                    TrayLog.Write("autostart command failed: " + ex.Message);
                    return 1;
                }
            }

            bool createdNew;
            using (Mutex mutex = new Mutex(true, MutexName, out createdNew))
            {
                if (!createdNew) return 0;
                try
                {
                    Application.EnableVisualStyles();
                    Application.SetCompatibleTextRenderingDefault(false);
                    Application.Run(new TrayContext());
                    return 0;
                }
                catch (Exception ex)
                {
                    TrayLog.Write("fatal: " + ex);
                    return 1;
                }
            }
        }
    }
}
