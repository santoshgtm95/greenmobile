import { useState } from 'react';
import {
  Alert,
  Chip,
  IconButton,
  Paper,
  Snackbar,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useMoneyFormatter, useSettings } from '../hooks/useSettings';
import { formatInstant } from '@shared/datetime';
import { SERVICE_STATUS_LABELS, type ServiceStatus } from '@shared/domain';
import type { CustomerDue } from '@shared/api';
import { historyTableSx } from './historyTableSx';
import { TableCardHeader } from './PageLayout';
import SaleDetailDialog from './SaleDetailDialog';
import ServiceDetailDialog from './ServiceDetailDialog';

const daysSince = (instant: string) => Math.max(0, Math.floor((Date.now() - Date.parse(instant)) / 86_400_000));

/** "Who owes us": unpaid sales and open repair balances, oldest first. Click a row to take the payment. */
export default function DuesPanel() {
  const money = useMoneyFormatter();
  const settings = useSettings().data;
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<CustomerDue | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const dues = useQuery({ queryKey: ['customers', 'dues'], queryFn: () => api.customers.dues() });

  const needle = search.trim().toLowerCase();
  const rows = (dues.data ?? []).filter(
    (d) => !needle || `${d.customerName} ${d.customerPhone ?? ''} ${d.number}`.toLowerCase().includes(needle),
  );
  const totalOwed = rows.reduce((sum, d) => sum + d.balance, 0);

  const reminder = (d: CustomerDue) =>
    [
      `Hello ${d.customerName},`,
      d.kind === 'SALE'
        ? `${money(d.balance, true)} is still owing on invoice ${d.number} from ${formatInstant(d.date)}.`
        : `${money(d.balance, true)} is owing on repair job ${d.number}${d.status === 'COMPLETED' ? ' — your device is ready to collect' : ''}.`,
      `Thank you, ${settings?.shopName ?? ''}${settings?.shopPhone ? ` (${settings.shopPhone})` : ''}`,
    ].join('\n');

  const copy = async (d: CustomerDue) => {
    try {
      await navigator.clipboard.writeText(reminder(d));
      setToast(`Reminder for ${d.customerName} copied. Paste it into your messages app.`);
    } catch {
      setToast('Could not copy the reminder.');
    }
  };

  return (
    <Paper sx={historyTableSx}>
      <TableCardHeader
        title="Who owes us"
        caption={`${rows.length} unpaid · ${money(totalOwed)} owed in total. Click a row to take the payment.`}
      >
        <TextField
          placeholder="Search name, phone or number"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          sx={{ flex: '1 1 260px', maxWidth: 480 }}
        />
      </TableCardHeader>
      {dues.isError && <Alert severity="error">Unable to load what customers owe.</Alert>}
      <TableContainer>
        <Table size="small" stickyHeader>
          <TableHead>
            <TableRow>
              <TableCell>Since</TableCell>
              <TableCell>Customer</TableCell>
              <TableCell>For</TableCell>
              <TableCell align="right">Total</TableCell>
              <TableCell align="right">Paid</TableCell>
              <TableCell align="right">Owing</TableCell>
              <TableCell align="right">Reminder</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {!dues.isLoading && rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={7} align="center" sx={{ py: 5, color: 'text.secondary' }}>
                  {search ? 'Nobody matches that search.' : 'Nobody owes the shop anything.'}
                </TableCell>
              </TableRow>
            )}
            {rows.map((d) => {
              const days = daysSince(d.date);
              return (
                <TableRow key={d.id} hover sx={{ cursor: 'pointer' }} onClick={() => setOpen(d)}>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    {formatInstant(d.date)}
                    <Typography
                      variant="caption"
                      sx={{ display: 'block', color: days > 30 ? 'error.main' : 'text.secondary' }}
                    >
                      {days === 0 ? 'today' : `${days} day${days === 1 ? '' : 's'}`}
                    </Typography>
                  </TableCell>
                  <TableCell sx={{ fontWeight: 600 }}>
                    {d.customerName}
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                      {d.customerPhone ?? 'No phone'}
                    </Typography>
                  </TableCell>
                  <TableCell>
                    {d.kind === 'SALE' ? 'Sale' : 'Repair'} {d.number}
                    {d.kind === 'SERVICE' && (
                      <Chip size="small" sx={{ ml: 1 }} label={SERVICE_STATUS_LABELS[d.status as ServiceStatus] ?? d.status} />
                    )}
                  </TableCell>
                  <TableCell align="right">{money(d.total)}</TableCell>
                  <TableCell align="right">{money(d.paid)}</TableCell>
                  <TableCell align="right" sx={{ fontWeight: 700, color: 'error.main' }}>
                    {money(d.balance)}
                  </TableCell>
                  <TableCell align="right" onClick={(e) => e.stopPropagation()}>
                    <Tooltip title="Copy a reminder message">
                      <IconButton size="small" aria-label={`Copy reminder for ${d.customerName}`} onClick={() => void copy(d)}>
                        <ContentCopyIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableContainer>

      {open?.kind === 'SALE' && (
        <SaleDetailDialog
          saleId={open.id}
          onClose={() => setOpen(null)}
          onChanged={(message) => {
            setToast(message);
            void dues.refetch();
          }}
        />
      )}
      {open?.kind === 'SERVICE' && (
        <ServiceDetailDialog serviceOrderId={open.id} onClose={() => setOpen(null)} onChanged={() => void dues.refetch()} />
      )}
      <Snackbar open={!!toast} autoHideDuration={4000} onClose={() => setToast(null)} message={toast} />
    </Paper>
  );
}
