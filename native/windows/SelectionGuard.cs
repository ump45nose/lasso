using System;
using System.Diagnostics;
using System.Text;
using System.Windows.Automation;

// UI Automation providers can block. Keep their calls out of the Electron loop.
internal static class SelectionGuard
{
    private static string Check(bool readSelection, string[] excluded)
    {
        var focus = AutomationElement.FocusedElement;
        if (focus == null) return "deny";
        var password = focus.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty, true);
        if (password is bool ? (bool)password : focus.Current.ControlType != ControlType.Document)
            return "deny";
        if (!readSelection) return "allow";

        // A provider can expose the selection after mouse-up, or return text
        // without bounding rectangles (selection-hook needs both). Query only
        // selected ranges. Never read the full document or simulate Ctrl+C.
        using (var process = Process.GetProcessById(focus.Current.ProcessId))
        {
            var app = process.ProcessName + ".exe";
            if (Array.Exists(excluded, name => String.Equals(app, name, StringComparison.OrdinalIgnoreCase)))
                return "deny";
            object value;
            if (!focus.TryGetCurrentPattern(TextPattern.Pattern, out value)) return "deny";
            foreach (var range in ((TextPattern)value).GetSelection())
            {
                var text = range.GetText(-1);
                if (!String.IsNullOrWhiteSpace(text) && focus.Equals(AutomationElement.FocusedElement))
                    return "selected " + Encode(app) + " " + Encode(text);
            }
            return "deny";
        }
    }

    private static string Encode(string text)
    {
        return Convert.ToBase64String(Encoding.UTF8.GetBytes(text));
    }

    [MTAThread]
    public static void Main(string[] excluded)
    {
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            long id;
            var parts = line.Split(' ');
            if (!long.TryParse(parts[0], out id)) continue;
            try { Console.WriteLine(id + " " + Check(parts.Length == 2 && parts[1] == "selection", excluded)); }
            catch (Exception) { Console.WriteLine(id + " deny"); }
        }
    }
}
