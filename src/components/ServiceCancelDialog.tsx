import { MovementDialog, summaryBoxSx, SummaryLine } from './MovementParts';
import CancelOutlinedIcon from '@mui/icons-material/CancelOutlined';
import { useState } from 'react';
import { Alert, Button, DialogActions, DialogContent, MenuItem, Paper, Stack, TextField } from '@mui/material';
import { useMutation } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useMoneyFormatter } from '../hooks/useSettings';
import ShopAccountSelect from './ShopAccountSelect';
import MoneyField from './MoneyField';
import CashInHandBox from './CashInHandBox';
import { PosApiError } from '@shared/errors';
import type { PaymentMethod } from '@shared/domain';
import type { ServiceOrderDetail } from '@shared/api';

/** Cancelling a job: everything the customer paid goes back, from cash in hand or a bank account. */
export default function ServiceCancelDialog({
  detail,
  onClose,
  onCancelled,
}: {
  detail: ServiceOrderDetail;
  onClose: () => void;
  onCancelled: () => void;
}) {
  const money = useMoneyFormatter();
  const { order } = detail;
  const [keep, setKeep] = useState(0);
  const refund = order.amountPaid - keep;
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('CASH');
  const [shopAccountId, setShopAccountId] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);

  const cancel = useMutation({
    mutationFn: () =>
      api.services.changeStatus({
        serviceOrderId: order.id,
        status: 'CANCELLED',
        note: reason.trim() || undefined,
        keepAmount: keep || undefined,
        paymentMethod: refund > 0 ? paymentMethod : undefined,
        shopAccountId: refund > 0 && paymentMethod !== 'CASH' ? shopAccountId : undefined,
        referenceNumber: undefined,
      }),
    onSuccess: onCancelled,
    onError: (err) => setError(err instanceof PosApiError ? err.message : 'Unable to cancel this job.'),
  });

  return (
    <MovementDialog
      maxWidth="xs"
      onClose={cancel.isPending ? undefined : onClose}
      icon={<CancelOutlinedIcon />}
      title={`Cancel ${order.serviceNumber}`}
      subtitle="Stop the repair and give the customer's money back"
    >
      <DialogContent dividers>
        <Stack spacing={2.5}>
          {error && <Alert severity="error">{error}</Alert>}
          <TextField label="Reason (optional)" value={reason} onChange={(e) => setReason(e.target.value)} />

          {order.amountPaid > 0 && (
            <MoneyField
              label="Keep as cancellation charge"
              value={keep}
              onChange={(v) => setKeep(Math.min(v, order.amountPaid))}
              helperText={`Up to ${money(order.amountPaid)} paid. The rest goes back to the customer.`}
            />
          )}

          <Paper variant="outlined" sx={summaryBoxSx}>
            <Stack spacing={0.75}>
              <SummaryLine label="Customer paid" value={money(order.amountPaid)} />
              {keep > 0 && <SummaryLine label="We keep" value={money(keep)} />}
              <SummaryLine
                strong
                label={refund > 0 ? 'Give back' : 'Nothing to give back'}
                value={money(refund)}
                tone={refund > 0 ? 'warning.main' : 'success.main'}
              />
            </Stack>
          </Paper>

          {refund > 0 && (
            <>
              <TextField
                select
                label="Give back by"
                value={paymentMethod === 'CASH' ? 'CASH' : 'BANK'}
                onChange={(e) => setPaymentMethod(e.target.value === 'CASH' ? 'CASH' : 'BANK_TRANSFER')}
              >
                <MenuItem value="CASH">Cash</MenuItem>
                <MenuItem value="BANK">Bank</MenuItem>
              </TextField>
              {paymentMethod === 'CASH' ? (
                <CashInHandBox />
              ) : (
                <ShopAccountSelect label="Given back from" value={shopAccountId} onChange={setShopAccountId} />
              )}
            </>
          )}
          {order.partsCost > 0 && (
            <Alert severity="info">
              {money(order.partsCost)} already spent on parts or costs for this job stays spent.
            </Alert>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={cancel.isPending}>
          Keep job
        </Button>
        <Button
          variant="contained"
          color="error"
          disabled={cancel.isPending || (refund > 0 && paymentMethod !== 'CASH' && !shopAccountId)}
          onClick={() => {
            setError(null);
            cancel.mutate();
          }}
        >
          {cancel.isPending ? 'Saving…' : refund > 0 ? `Give back ${money(refund)} and cancel` : 'Cancel job'}
        </Button>
      </DialogActions>
    </MovementDialog>
  );
}
