import { MovementDialog, summaryBoxSx } from './MovementParts';
import HandshakeOutlinedIcon from '@mui/icons-material/HandshakeOutlined';
import { useState } from 'react';
import {
  Alert,
  Button,
  DialogActions,
  DialogContent,
  Divider,
  MenuItem,
  Paper,
  Stack,
  TextField,
} from '@mui/material';
import { useMutation } from '@tanstack/react-query';
import { api } from '../lib/api';
import MoneyField from './MoneyField';
import { useMoneyFormatter } from '../hooks/useSettings';
import { SummaryLine } from './MovementParts';
import ShopAccountSelect from './ShopAccountSelect';
import CashInHandBox from './CashInHandBox';
import { PosApiError } from '@shared/errors';
import type { PaymentMethod } from '@shared/domain';
import type { ServiceOrderDetail } from '@shared/api';

/**
 * Handing the device back: settle what is still owed, then mark it delivered —
 * one step, one database transaction in the main process.
 *
 * A job with no parts or labour lines is charged its estimate (editable here),
 * recorded as a "Repair charge" line so reports and receipts include it.
 */
export default function ServiceDeliverDialog({
  detail,
  onClose,
  onDelivered,
}: {
  detail: ServiceOrderDetail;
  onClose: () => void;
  onDelivered: () => void;
}) {
  const money = useMoneyFormatter();
  const { order } = detail;
  // Cost-only lines charge nothing, so the estimate is still what the customer pays.
  const unpriced = order.finalCost === 0;

  const [charge, setCharge] = useState(unpriced ? order.estimatedCost : order.finalCost);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('CASH');
  const [referenceNumber, setReferenceNumber] = useState('');
  const [shopAccountId, setShopAccountId] = useState('');
  const [error, setError] = useState<string | null>(null);

  const remaining = Math.max(0, charge - order.amountPaid);
  const overpaid = order.amountPaid - charge;
  // Money changes hands either way: taken in, or given back.
  const moving = remaining > 0 || overpaid > 0;

  const deliver = useMutation({
    mutationFn: () =>
      api.services.changeStatus({
        serviceOrderId: order.id,
        status: 'DELIVERED',
        note: undefined,
        charge: unpriced ? charge : undefined,
        paymentMethod: moving ? paymentMethod : undefined,
        shopAccountId: moving && paymentMethod !== 'CASH' ? shopAccountId : undefined,
        referenceNumber: referenceNumber.trim() || undefined,
      }),
    onSuccess: onDelivered,
    onError: (err) =>
      setError(err instanceof PosApiError ? err.message : 'Unable to mark this job delivered.'),
  });

  return (
    <MovementDialog
      maxWidth="xs"
      onClose={deliver.isPending ? undefined : onClose}
      icon={<HandshakeOutlinedIcon />}
      title={`Deliver ${order.serviceNumber}`}
      subtitle="Hand the device back and take the payment"
    >
      <DialogContent dividers>
        <Stack spacing={2.5}>
          {error && <Alert severity="error">{error}</Alert>}

          {unpriced && (
            <MoneyField
              label="Repair charge"
              value={charge}
              onChange={setCharge}
              helperText="No parts or labour lines yet — the total the customer pays. Starts at the estimate."
              fullWidth
            />
          )}

          <Paper variant="outlined" sx={summaryBoxSx}>
            <Stack spacing={0.75}>
              <SummaryLine label="Total charge" value={money(charge)} />
              <SummaryLine label="Paid so far (incl. deposit)" value={money(order.amountPaid)} />
              <Divider sx={{ my: 0.5 }} />
              <SummaryLine
                strong
                label={remaining > 0 ? 'Take now' : overpaid > 0 ? 'Give back' : 'Nothing to take'}
                value={money(remaining > 0 ? remaining : Math.max(0, overpaid))}
                tone={remaining > 0 ? 'error.main' : overpaid > 0 ? 'warning.main' : 'success.main'}
              />
            </Stack>
          </Paper>

          {overpaid > 0 && (
            <Alert severity="info">
              The repair came to less than the customer paid. Give back {money(overpaid)}; it comes
              out of cash in hand or the bank account you choose.
            </Alert>
          )}

          {moving && (
            <TextField
              select
              label={remaining > 0 ? 'Paid by' : 'Give back by'}
              value={paymentMethod === 'CASH' ? 'CASH' : 'BANK'}
              // Cash goes into cash in hand; Bank into the chosen shop account.
              onChange={(e) => setPaymentMethod(e.target.value === 'CASH' ? 'CASH' : 'BANK_TRANSFER')}
            >
              <MenuItem value="CASH">Cash</MenuItem>
              <MenuItem value="BANK">Bank</MenuItem>
            </TextField>
          )}
          {moving && paymentMethod === 'CASH' && <CashInHandBox />}
          {moving && paymentMethod !== 'CASH' && (
            <>
              <ShopAccountSelect
                label={remaining > 0 ? 'Received into' : 'Given back from'}
                value={shopAccountId}
                onChange={setShopAccountId}
              />
              <TextField
                label="Reference"
                value={referenceNumber}
                onChange={(e) => setReferenceNumber(e.target.value)}
                helperText="Transfer reference, so it can be matched to the statement"
              />
            </>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={deliver.isPending}>
          Cancel
        </Button>
        <Button
          variant="contained"
          color="success"
          disabled={deliver.isPending || (moving && paymentMethod !== 'CASH' && !shopAccountId)}
          onClick={() => {
            setError(null);
            deliver.mutate();
          }}
        >
          {deliver.isPending
            ? 'Saving…'
            : remaining > 0
              ? `Take ${money(remaining)} and deliver`
              : overpaid > 0
                ? `Give back ${money(overpaid)} and deliver`
                : 'Mark delivered'}
        </Button>
      </DialogActions>
    </MovementDialog>
  );
}
