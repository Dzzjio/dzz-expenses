import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowRight, Inbox } from "lucide-react";

import { useAuth } from "@/hooks/use-auth";
import { syncedAgo } from "@/lib/bank";
import { fetchBankConnection, fetchPendingBankTxs } from "@/lib/bank-data";
import { Card, CardContent } from "@/components/ui/card";

/** Home-page nudge: how many Revolut payments wait in /review, or a reconnect prompt. */
export function ReviewCard() {
  const { user } = useAuth();
  const { data: connection } = useQuery({
    queryKey: ["bank-connection", user?.id],
    queryFn: fetchBankConnection,
    enabled: !!user,
  });
  const { data: txs = [] } = useQuery({
    queryKey: ["bank-txs", user?.id],
    queryFn: fetchPendingBankTxs,
    enabled: !!user,
  });

  if (!connection && txs.length === 0) return null;

  if (connection?.status === "expired") {
    return (
      <Card className="border-destructive/50">
        <CardContent className="py-3">
          <Link
            to="/review"
            className="flex items-center gap-2 text-sm font-medium text-destructive hover:underline"
          >
            <AlertTriangle className="h-4 w-4" /> Revolut access expired · Reconnect Revolut
            <ArrowRight className="h-4 w-4" />
          </Link>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardContent className="flex flex-wrap items-center justify-between gap-2 py-3">
        <Link to="/review" className="flex items-center gap-2 text-sm font-medium hover:underline">
          <Inbox className="h-4 w-4" />
          {txs.length === 0
            ? "Nothing to review"
            : `${txs.length} ${txs.length === 1 ? "payment" : "payments"} to review`}
          <ArrowRight className="h-4 w-4" />
        </Link>
        {connection && (
          <span className="text-xs text-muted-foreground">
            {connection.status === "error"
              ? "Last sync failed"
              : syncedAgo(connection.last_synced_at)}
          </span>
        )}
      </CardContent>
    </Card>
  );
}
