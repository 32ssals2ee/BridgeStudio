using System;
using System.IO;
using System.Text;
using System.Threading.Tasks;

namespace BridgeDesktop
{
    internal enum CloseIntent { Window, Background, Exit }

    internal static class ClosePreference
    {
        internal static readonly string[] Choices = { "tray", "background", "exit", "smart" };

        internal static string Read(string path, CloseIntent intent = CloseIntent.Window)
        {
            // Explicit commands are one-shot, even if the saved preference is unavailable.
            if (intent == CloseIntent.Background) return "background";
            if (intent == CloseIntent.Exit) return "exit";
            try
            {
                string value = File.ReadAllText(path, Encoding.ASCII).Trim();
                if (Array.IndexOf(Choices, value) >= 0) return value;
            }
            catch (FileNotFoundException) { }
            catch (DirectoryNotFoundException) { }
            return "ask";
        }

        internal static void Remember(string path, string choice)
        {
            // A preference selected from the tray while the question was open takes precedence.
            if (Read(path) != "ask") return;
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            string temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllText(temp, choice, Encoding.ASCII);
                if (File.Exists(path)) File.Replace(temp, path, null);
                else File.Move(temp, path);
            }
            finally { File.Delete(temp); }
        }

        internal static string Resolve(string choice, bool active)
        {
            if (choice != "smart") return choice;
            return active ? "background" : "exit";
        }
    }

    // Owned by the UI thread. A reply belongs to exactly one request and navigation.
    internal sealed class CloseRequest
    {
        internal readonly string Challenge = Guid.NewGuid().ToString("N");
        internal readonly string Document, Source;
        readonly TaskCompletionSource<bool> result = new TaskCompletionSource<bool>(
            TaskCreationOptions.RunContinuationsAsynchronously);

        internal CloseRequest(string document, string source)
        {
            Document = document;
            Source = source;
        }

        internal void Reply(string document, string source, string message)
        {
            if (document != Document || source != Source) return;
            string prefix = "close-result " + Challenge + " ";
            if (message == prefix + "active") result.TrySetResult(true);
            else if (message == prefix + "idle") result.TrySetResult(false);
            else if (message == prefix + "failed") Cancel();
        }

        internal void Cancel() { result.TrySetCanceled(); }

        internal async Task<bool> WaitAsync(Task injection, int timeout)
        {
            Task delay = Task.Delay(timeout);
            if (await Task.WhenAny(injection, delay) != injection) throw new TimeoutException();
            await injection;
            if (await Task.WhenAny(result.Task, delay) != result.Task) throw new TimeoutException();
            return await result.Task;
        }
    }
}
