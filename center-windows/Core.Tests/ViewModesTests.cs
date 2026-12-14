using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

public class ViewModesTests
{
    [Fact]
    public void NewInstallsStartSimpleAndExistingOnesExpert()
    {
        Assert.Equal(ViewModes.Simple, ViewModes.Initial(null, settingsExisted: false, signedIn: false));
        Assert.Equal(ViewModes.Expert, ViewModes.Initial(null, settingsExisted: true, signedIn: false));
        Assert.Equal(ViewModes.Expert, ViewModes.Initial(null, settingsExisted: false, signedIn: true));
    }

    [Fact]
    public void ASavedChoiceIsKept()
    {
        Assert.Equal(ViewModes.Simple, ViewModes.Initial("simple", settingsExisted: true, signedIn: true));
        Assert.Equal(ViewModes.Expert, ViewModes.Initial("expert", settingsExisted: false, signedIn: false));
        // Something unknown is decided again like an unset value.
        Assert.Equal(ViewModes.Simple, ViewModes.Initial("weird", settingsExisted: false, signedIn: false));
    }

    [Fact]
    public void TheEnvironmentWinsAndTheStartPageFollowsTheView()
    {
        Assert.Equal(ViewModes.Expert, ViewModes.Effective("expert", "simple"));
        Assert.Equal(ViewModes.Simple, ViewModes.Effective("Basit", "expert"));
        Assert.Equal(ViewModes.Simple, ViewModes.Effective(null, "simple"));
        Assert.Equal(ViewModes.Expert, ViewModes.Effective("", null));
        Assert.Equal("home", ViewModes.StartPage(ViewModes.Simple));
        Assert.Equal("hosts", ViewModes.StartPage(ViewModes.Expert));
    }

    [Fact]
    public void TheChoiceIsSavedWithTheSettings()
    {
        var dir = Path.Combine(Path.GetTempPath(), "wc-viewmode-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new SettingsStore(dir);
            store.Save(new Settings { ViewMode = ViewModes.Simple });
            var (loaded, existed) = store.Load();
            Assert.True(existed);
            Assert.Equal(ViewModes.Simple, loaded.ViewMode);
            Assert.Null(new Settings().ViewMode);
        }
        finally { try { Directory.Delete(dir, true); } catch (IOException) { } }
    }
}
