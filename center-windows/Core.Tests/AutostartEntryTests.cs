using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

public class AutostartEntryTests
{
    [Theory]
    [InlineData("\"C:\\Users\\Bora\\AppData\\Local\\Programs\\WECOMMANDER Center\\WecommanderCenter.exe\" --hidden",
        "C:\\Users\\Bora\\AppData\\Local\\Programs\\WECOMMANDER Center\\WecommanderCenter.exe")]
    [InlineData("C:\\Apps\\WecommanderCenter.exe --hidden", "C:\\Apps\\WecommanderCenter.exe")]
    [InlineData("C:\\Program Files\\W C\\WecommanderCenter.exe --hidden", "C:\\Program Files\\W C\\WecommanderCenter.exe")]
    public void FindsTheProgram(string command, string path) => Assert.Equal(path, AutostartEntry.TargetPath(command));

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("\"")]
    public void NoProgramInAnEmptyCommand(string? command) => Assert.Null(AutostartEntry.TargetPath(command));

    [Fact]
    public void StaleOnlyWhenTheProgramIsGone()
    {
        const string command = "\"C:\\Old\\WecommanderCenter.exe\" --hidden";
        Assert.True(AutostartEntry.IsStale(command, _ => false));
        Assert.False(AutostartEntry.IsStale(command, _ => true));
        Assert.False(AutostartEntry.IsStale(null, _ => false));
    }
}
