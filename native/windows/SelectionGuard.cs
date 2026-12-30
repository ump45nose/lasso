using System;
using System.Windows.Automation;

// selection-hook does not expose UIA_IsPasswordPropertyId. Run the UIA
// provider call outside Electron so a stalled application can't block the UI.
// Only request numbers and decisions cross these pipes, never selected text.
internal static class SelectionGuard
{
    private static bool CanShow()
    {
        try
        {
            var focus = AutomationElement.FocusedElement;
            if (focus == null) return false;
            var password = focus.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty, true);
            if (password is bool) return !(bool)password;
            // Providers can omit IsPassword on document surfaces, but an
            // editable field must explicitly report that it is unprotected.
            return focus.Current.ControlType == ControlType.Document;
        }
        catch (Exception)
        {
            return false;
        }
    }

    [MTAThread]
    public static void Main()
    {
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            long id;
            if (long.TryParse(line, out id))
                Console.WriteLine(id + (CanShow() ? " allow" : " deny"));
        }
    }
}
