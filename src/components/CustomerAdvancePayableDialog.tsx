import { MovementDialog } from './MovementParts';
import CallMadeIcon from '@mui/icons-material/CallMade';
import {
  Alert,
  Button,
  DialogActions,
  DialogContent,
  Paper,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useMoneyFormatter } from '../hooks/useSettings';
import { historyTableSx } from './historyTableSx';

type Creditor = { name: string; account: string | null; count: number; remaining: number };

/** What the shop still has to pay out to customers, one line per customer, biggest amount first. */
export default function CustomerAdvancePayableDialog({ onClose }: { onClose: () => void }) {
  const money = useMoneyFormatter();
  const open = useQuery({
    queryKey: ['bankAdvances', 'payable'],
    // Every open advance, a page (the API's 200 limit) at a time.
    queryFn: async () => {
      const rows = [];
      for (let page = 0; ; page++) {
        const result = await api.banking.listAdvances({ status: 'OPEN', page, pageSize: 200 });
        rows.push(...result.rows);
        if (rows.length >= result.total || result.rows.length === 0) return rows;
      }
    },
  });

  const byCustomer = new Map<string, Creditor>();
  for (const row of open.data ?? []) {
    const name = (row.fromName || row.fromAccountName || 'Unknown').trim();
    const key = name.toLowerCase();
    const creditor = byCustomer.get(key) ?? { name, account: null, count: 0, remaining: 0 };
    creditor.account ??= row.fromAccountNumber || null;
    creditor.count += 1;
    creditor.remaining += row.remaining;
    byCustomer.set(key, creditor);
  }
  const creditors = [...byCustomer.values()].sort((a, b) => b.remaining - a.remaining);
  const total = creditors.reduce((sum, c) => sum + c.remaining, 0);

  return (
    <MovementDialog
      maxWidth="sm"
      onClose={onClose}
      icon={<CallMadeIcon />}
      title="Payable"
      subtitle="What the shop still owes customers, biggest first"
    >
      <DialogContent dividers>
        {open.isError && <Alert severity="error">Unable to load open advances.</Alert>}
        {open.isLoading && <Typography color="text.secondary">Loading…</Typography>}
        {open.data && creditors.length === 0 && (
          <Typography color="text.secondary">Nothing left to pay.</Typography>
        )}
        {creditors.length > 0 && (
          <Paper sx={historyTableSx}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Customer</TableCell>
                  <TableCell align="right">Advances</TableCell>
                  <TableCell align="right">To pay</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {creditors.map((c) => (
                  <TableRow key={c.name.toLowerCase()}>
                    <TableCell>
                      <Typography variant="body2" sx={{ fontWeight: 600 }}>{c.name}</Typography>
                      {c.account && (
                        <Typography variant="caption" color="text.secondary">{c.account}</Typography>
                      )}
                    </TableCell>
                    <TableCell align="right">{c.count}</TableCell>
                    <TableCell
                      align="right"
                      sx={{ fontVariantNumeric: 'tabular-nums', fontWeight: 700, color: 'warning.main', whiteSpace: 'nowrap' }}
                    >
                      {money(c.remaining)}
                    </TableCell>
                  </TableRow>
                ))}
                <TableRow>
                  <TableCell sx={{ fontWeight: 700 }}>Total</TableCell>
                  <TableCell />
                  <TableCell align="right" sx={{ fontVariantNumeric: 'tabular-nums', fontWeight: 700, whiteSpace: 'nowrap' }}>
                    {money(total)}
                  </TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </Paper>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Close</Button>
      </DialogActions>
    </MovementDialog>
  );
}
