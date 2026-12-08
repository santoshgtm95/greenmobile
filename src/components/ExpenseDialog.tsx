import { MovementDialog } from './MovementParts';
import ReceiptOutlinedIcon from '@mui/icons-material/ReceiptOutlined';
import { useState } from 'react';
import {
  Alert,
  Button,
  DialogActions,
  DialogContent,
  MenuItem,
  Stack,
  TextField,
} from '@mui/material';
import { useMutation } from '@tanstack/react-query';
import { api } from '../lib/api';
import MoneyField from './MoneyField';
import { PosApiError } from '@shared/errors';
import { requiresReference, type PaymentMethod } from '@shared/domain';
import ShopAccountSelect from './ShopAccountSelect';
import CashInHandBox from './CashInHandBox';
import { businessDay } from '@shared/datetime';
import type { Expense, ExpenseCategory, RecurringBill } from '@shared/api';

/** Expense form (spec §19, §73). `expense === null` means "create". */
export default function ExpenseDialog({
  expense,
  bill,
  categories,
  onClose,
  onSaved,
}: {
  expense: Expense | null;
  /** Paying a regular bill: the form starts from the bill and the expense is linked to it. */
  bill?: RecurringBill;
  categories: ExpenseCategory[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const isEdit = expense !== null;

  const [form, setForm] = useState({
    categoryId: expense?.categoryId ?? bill?.categoryId ?? categories[0]?.id ?? '',
    expenseDay: expense?.expenseDay ?? businessDay(),
    description: expense?.description ?? (bill ? `${bill.name} (${bill.dueDate.slice(0, 7)})` : ''),
    amount: expense?.amount ?? bill?.amount ?? 0,
    paymentMethod: (expense?.paymentMethod as PaymentMethod) ?? 'CASH',
    shopAccountId: expense?.shopAccountId ?? '',
    bankCharges: expense?.bankCharges ?? 0,
    referenceNumber: expense?.referenceNumber ?? '',
    notes: expense?.notes ?? '',
  });
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  const save = useMutation({
    mutationFn: () => {
      const payload = {
        categoryId: form.categoryId,
        expenseDay: form.expenseDay,
        description: form.description.trim(),
        amount: form.amount,
        paymentMethod: form.paymentMethod,
        shopAccountId: isBank ? form.shopAccountId : undefined,
        bankCharges: isBank ? form.bankCharges : undefined,
        referenceNumber: form.referenceNumber.trim() || undefined,
        notes: form.notes.trim() || undefined,
      };
      return isEdit
        ? api.expenses.update({ ...payload, id: expense.id })
        : api.expenses.create({ ...payload, recurringBillId: bill?.id });
    },
    onSuccess: onSaved,
    onError: (err) => {
      if (err instanceof PosApiError) {
        setError(err.message);
        setFieldErrors(err.fields ?? {});
      } else {
        setError('Unable to save this expense.');
      }
    },
  });

  const referenceRequired = requiresReference(form.paymentMethod);
  // Cash comes out of cash in hand; Bank out of the chosen shop account.
  const isBank = form.paymentMethod !== 'CASH';
  // An edit paid from the same place has already taken the old amount out.
  const samePlace =
    expense !== null &&
    (expense.paymentMethod !== 'CASH') === isBank &&
    (!isBank || expense.shopAccountId === form.shopAccountId);
  const charges = isBank ? form.bankCharges : 0;
  const spend = samePlace ? form.amount + charges - expense.amount - expense.bankCharges : form.amount + charges;

  return (
    <MovementDialog
      maxWidth="sm"
      onClose={onClose}
      icon={<ReceiptOutlinedIcon />}
      title={isEdit ? `Edit ${expense.expenseNumber}` : bill ? `Pay ${bill.name}` : 'Add expense'}
      subtitle="Money the shop spent: rent, bills, wages and the like"
    >
      <DialogContent dividers>
        <Stack spacing={2.5} sx={{ pt: 1 }}>
          {error && <Alert severity="error">{error}</Alert>}

          {categories.length === 0 && (
            <Alert severity="warning">
              There are no active expense categories. Add one from the Categories button first.
            </Alert>
          )}

          <Stack direction="row" spacing={2}>
            <TextField
              select
              label="Category"
              required
              value={form.categoryId}
              onChange={(e) => set('categoryId', e.target.value)}
              error={Boolean(fieldErrors.categoryId)}
              helperText={fieldErrors.categoryId}
            >
              {categories.map((c) => (
                <MenuItem key={c.id} value={c.id}>
                  {c.name}
                </MenuItem>
              ))}
            </TextField>

            <TextField
              label="Date"
              type="date"
              required
              value={form.expenseDay}
              onChange={(e) => set('expenseDay', e.target.value)}
              slotProps={{ inputLabel: { shrink: true } }}
              error={Boolean(fieldErrors.expenseDay)}
              helperText={fieldErrors.expenseDay}
            />
          </Stack>

          <TextField
            label="Description"
            required
            autoFocus
            value={form.description}
            onChange={(e) => set('description', e.target.value)}
            error={Boolean(fieldErrors.description)}
            helperText={fieldErrors.description ?? 'What the money was spent on'}
          />

          <Stack direction="row" spacing={2}>
            <MoneyField
              label="Amount"
              value={form.amount}
              onChange={(v) => set('amount', v)}
              error={Boolean(fieldErrors.amount)}
              helperText={fieldErrors.amount}
            />
            {isBank && (
              <MoneyField
                label="Bank charges"
                value={form.bankCharges}
                onChange={(v) => set('bankCharges', v)}
                helperText="Taken by the bank"
              />
            )}

            <TextField
              select
              label="Paid by"
              value={isBank ? 'BANK' : 'CASH'}
              onChange={(e) =>
                // An edited card or mobile expense keeps its method while it stays "Bank".
                set(
                  'paymentMethod',
                  e.target.value === 'CASH'
                    ? 'CASH'
                    : expense && expense.paymentMethod !== 'CASH'
                      ? (expense.paymentMethod as PaymentMethod)
                      : 'BANK_TRANSFER',
                )
              }
              sx={{ minWidth: 140 }}
            >
              <MenuItem value="CASH">Cash</MenuItem>
              <MenuItem value="BANK">Bank</MenuItem>
            </TextField>
          </Stack>

          {isBank ? (
            <ShopAccountSelect
              label="Paid from account"
              value={form.shopAccountId}
              onChange={(id) => set('shopAccountId', id)}
              error={Boolean(fieldErrors.shopAccountId)}
              helperText={fieldErrors.shopAccountId}
              spend={spend}
            />
          ) : (
            <CashInHandBox spend={spend} />
          )}

          {referenceRequired && (
            <TextField
              label="Reference number"
              value={form.referenceNumber}
              onChange={(e) => set('referenceNumber', e.target.value)}
              helperText="Transfer or card reference, so it can be matched to a bank statement"
            />
          )}

          <TextField
            label="Notes"
            multiline
            minRows={2}
            value={form.notes}
            onChange={(e) => set('notes', e.target.value)}
          />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="contained"
          onClick={() => {
            setError(null);
            setFieldErrors({});
            save.mutate();
          }}
          disabled={
            save.isPending ||
            !form.categoryId ||
            (isBank && !form.shopAccountId) ||
            !form.description.trim() ||
            form.amount <= 0
          }
        >
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
      </DialogActions>
    </MovementDialog>
  );
}
