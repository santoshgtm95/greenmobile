import { useState } from 'react';
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  MenuItem,
  Stack,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import AddIcon from '@mui/icons-material/Add';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../hooks/useAuth';
import { useMoneyFormatter } from '../hooks/useSettings';
import { formatBusinessDay } from '@shared/datetime';
import { PosApiError } from '@shared/errors';
import type { ExpenseCategory, RecurringBill } from '@shared/api';
import MoneyField from './MoneyField';
import ExpenseDialog from './ExpenseDialog';

/** "Overdue 3 days", "Due today", "Due in 5 days", "Paid 2 Dec". */
export function billStateLabel(b: RecurringBill): string {
  if (b.state === 'PAID') return `Paid ${b.lastPaidDay ? formatBusinessDay(b.lastPaidDay) : ''}`;
  if (b.daysUntilDue < 0) return `Overdue ${-b.daysUntilDue} day${b.daysUntilDue === -1 ? '' : 's'}`;
  if (b.daysUntilDue === 0) return 'Due today';
  return `Due in ${b.daysUntilDue} day${b.daysUntilDue === 1 ? '' : 's'}`;
}

const STATE_COLOR = { PAID: 'success', OVERDUE: 'error', DUE_SOON: 'warning', UPCOMING: 'default' } as const;

/** Regular bills on the Expenses page: what is due this month, and Pay records the expense. */
export default function RegularBillsPanel({ categories }: { categories: ExpenseCategory[] }) {
  const { can } = useAuth();
  const money = useMoneyFormatter();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<RecurringBill | null | undefined>(undefined);
  const [paying, setPaying] = useState<RecurringBill | null>(null);

  const bills = useQuery({ queryKey: ['expenses', 'bills'], queryFn: () => api.expenses.bills() });
  const rows = bills.data ?? [];
  const unpaid = rows.filter((b) => b.isActive && b.state !== 'PAID');

  // Opens by itself while a bill is overdue or due soon; otherwise stays folded until clicked.
  const urgent = unpaid.some((b) => b.state === 'OVERDUE' || b.state === 'DUE_SOON');
  const [open, setOpen] = useState<boolean | null>(null);

  return (
    <Accordion
      disableGutters
      expanded={open ?? urgent}
      onChange={(_e, next) => setOpen(next)}
      sx={{ borderRadius: 2, '&::before': { display: 'none' } }}
      variant="outlined"
    >
      <AccordionSummary expandIcon={<ExpandMoreIcon />}>
        <Stack direction="row" spacing={1.5} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
          <Typography sx={{ fontWeight: 700 }}>Regular bills</Typography>
          <Typography variant="body2" color="text.secondary">
            {rows.length === 0
              ? 'Rent, salary, electricity: set them up once and pay each month from here.'
              : `${unpaid.length} still to pay this month · ${money(unpaid.reduce((s, b) => s + b.amount, 0))}`}
          </Typography>
          {unpaid.some((b) => b.state === 'OVERDUE') && <Chip size="small" color="error" label="Overdue" />}
        </Stack>
      </AccordionSummary>
      <AccordionDetails sx={{ p: 0 }}>
      {can('expenses.manage') && (
        <Box sx={{ px: 2, pb: 1 }}>
          <Button size="small" startIcon={<AddIcon />} onClick={() => setEditing(null)}>
            Add bill
          </Button>
        </Box>
      )}
      {rows.length > 0 && (
        <TableContainer>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Bill</TableCell>
                <TableCell>Due</TableCell>
                <TableCell align="right">Usual amount</TableCell>
                <TableCell>This month</TableCell>
                <TableCell align="right">Actions</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map((b) => (
                <TableRow key={b.id} hover sx={{ opacity: b.isActive ? 1 : 0.55 }}>
                  <TableCell sx={{ fontWeight: 600 }}>
                    {b.name}
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                      {b.categoryName}
                    </Typography>
                  </TableCell>
                  <TableCell>{formatBusinessDay(b.dueDate)}</TableCell>
                  <TableCell align="right">{money(b.amount)}</TableCell>
                  <TableCell>
                    {b.isActive ? (
                      <Chip size="small" color={STATE_COLOR[b.state]} label={billStateLabel(b)} />
                    ) : (
                      <Chip size="small" label="Stopped" />
                    )}
                  </TableCell>
                  <TableCell align="right">
                    <Stack direction="row" spacing={1} sx={{ justifyContent: 'flex-end' }}>
                      {can('expenses.manage') && b.isActive && b.state !== 'PAID' && (
                        <Button size="small" variant="contained" onClick={() => setPaying(b)}>
                          Pay
                        </Button>
                      )}
                      {can('expenses.edit') && (
                        <Button size="small" onClick={() => setEditing(b)}>
                          Edit
                        </Button>
                      )}
                    </Stack>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      )}
      </AccordionDetails>

      {editing !== undefined && (
        <BillDialog bill={editing} categories={categories} onClose={() => setEditing(undefined)} />
      )}
      {paying && (
        <ExpenseDialog
          expense={null}
          bill={paying}
          categories={categories}
          onClose={() => setPaying(null)}
          onSaved={() => {
            setPaying(null);
            void queryClient.invalidateQueries({ queryKey: ['expenses'] });
            void queryClient.invalidateQueries({ queryKey: ['expenseSummary'] });
          }}
        />
      )}
    </Accordion>
  );
}

function BillDialog({
  bill,
  categories,
  onClose,
}: {
  bill: RecurringBill | null;
  categories: ExpenseCategory[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(bill?.name ?? '');
  const [categoryId, setCategoryId] = useState(bill?.categoryId ?? categories[0]?.id ?? '');
  const [amount, setAmount] = useState(bill?.amount ?? 0);
  const [dueDay, setDueDay] = useState(String(bill?.dueDay ?? 1));
  const [isActive, setIsActive] = useState(bill ? bill.isActive === 1 : true);
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: () =>
      api.expenses.saveBill({ id: bill?.id, name: name.trim(), categoryId, amount, dueDay: Number(dueDay), isActive }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['expenses', 'bills'] });
      onClose();
    },
    onError: (err) => setError(err instanceof PosApiError ? err.message : 'Unable to save this bill.'),
  });

  const day = Number(dueDay);
  const valid = name.trim() && categoryId && amount > 0 && Number.isInteger(day) && day >= 1 && day <= 31;

  return (
    <Dialog open onClose={save.isPending ? undefined : onClose} maxWidth="xs" fullWidth>
      <DialogTitle>{bill ? `Edit ${bill.name}` : 'Add regular bill'}</DialogTitle>
      <DialogContent dividers>
        <Stack spacing={2.5}>
          {error && <Alert severity="error">{error}</Alert>}
          <TextField label="Name" required autoFocus placeholder="e.g. Shop rent" value={name} onChange={(e) => setName(e.target.value)} />
          <TextField select label="Category" required value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            {categories.map((c) => (
              <MenuItem key={c.id} value={c.id}>
                {c.name}
              </MenuItem>
            ))}
          </TextField>
          <MoneyField label="Usual amount" value={amount} onChange={setAmount} helperText="You can change it when paying, e.g. for electricity." />
          <TextField
            label="Due day of the month"
            type="number"
            value={dueDay}
            onChange={(e) => setDueDay(e.target.value)}
            slotProps={{ htmlInput: { min: 1, max: 31 } }}
            helperText="1 to 31. Months that are shorter use their last day."
          />
          {bill && (
            <FormControlLabel
              control={<Switch checked={isActive} onChange={(e) => setIsActive(e.target.checked)} />}
              label={isActive ? 'Active' : 'Stopped (no more reminders)'}
            />
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={save.isPending}>
          Cancel
        </Button>
        <Button
          variant="contained"
          disabled={!valid || save.isPending}
          onClick={() => {
            setError(null);
            save.mutate();
          }}
        >
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
