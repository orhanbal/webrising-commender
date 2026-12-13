using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// İşlemler (V2 B03): the count of operations that may have run (UNKNOWN and
/// recent INTERRUPTED) on the approvals entry, read every 30 s while signed in.
/// The İşlemler window reads its own list every 10 s while it is open.
/// </summary>
public partial class App
{
    private DateTime _lastOperationsPoll = DateTime.MinValue;
    private volatile bool _operationsBusy;
    private int _operationsGeneration;

    /// <summary>UNKNOWN + recent INTERRUPTED operations of the organization (0 on a server without the routes).</summary>
    public int OperationsAttention { get; private set; }

    private void ResetOperations()
    {
        _operationsGeneration++;
        OperationsAttention = 0;
        _lastOperationsPoll = DateTime.MinValue;
    }

    /// <summary>Read now (after the İşlemler window read a newer list).</summary>
    public void SetOperationsAttention(int count)
    {
        if (count == OperationsAttention) return;
        OperationsAttention = count;
        Publish();
    }

    /// <summary>From the tick: one read every 30 s while signed in. Never waits.</summary>
    private void PollOperations()
    {
        if (_operationsBusy || Credentials() is not { } c || DateTime.UtcNow - _lastOperationsPoll < Operations.BadgeEvery) return;
        _lastOperationsPoll = DateTime.UtcNow;
        _operationsBusy = true;
        var generation = _operationsGeneration;
        var (gateway, token) = c;
        _ = Task.Run(async () =>
        {
            int? count = null;
            try
            {
                var page = await gateway.OperationsAsync(token);
                count = Operations.AttentionCount(page.Items, DateTimeOffset.UtcNow);
            }
            catch (GatewayException e) when (e.Status == 404 && e.Code.Length == 0)
            {
                count = 0; // a server from before the operations routes
            }
            catch (GatewayException) { /* read again next time */ }
            catch (Exception e) { LogCrash(e); }
            _ui.TryEnqueue(() =>
            {
                try
                {
                    if (generation != _operationsGeneration || count is not { } n) return;
                    SetOperationsAttention(n);
                }
                finally { _operationsBusy = false; }
            });
        });
    }
}
