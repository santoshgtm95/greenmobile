import { MovementDialog } from './MovementParts';
import BuildOutlinedIcon from '@mui/icons-material/BuildOutlined';
import { useEffect, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  MenuItem,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import PrintIcon from '@mui/icons-material/Print';
import PictureAsPdfIcon from '@mui/icons-material/PictureAsPdf';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined';
import AddIcon from '@mui/icons-material/Add';
import SaveIcon from '@mui/icons-material/Save';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../hooks/useAuth';
import { useMoneyFormatter } from '../hooks/useSettings';
import MoneyField from './MoneyField';
import ServicePartPicker from './ServicePartPicker';
import ServiceDeliverDialog from './ServiceDeliverDialog';
import ServiceCancelDialog from './ServiceCancelDialog';
import ShopAccountSelect from './ShopAccountSelect';
import CashInHandBox from './CashInHandBox';
import { PosApiError } from '@shared/errors';
import {
  SERVICE_STATUS_LABELS,
  SERVICE_STATUS_TRANSITIONS,
  SERVICE_ITEM_TYPE_LABELS,
  PAYMENT_METHOD_LABELS,
  type PaymentMethod,
  type ServiceItemType,
  type ServiceStatus,
} from '@shared/domain';
import { formatInstant } from '@shared/datetime';

/** Full job sheet: diagnosis, parts, labour, payments, status and printing. */
export default function ServiceDetailDialog({
  serviceOrderId,
  onClose,
  onChanged,
}: {
  serviceOrderId: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { can } = useAuth();
  const money = useMoneyFormatter();

  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [diagnosis, setDiagnosis] = useState('');
  const [partPickerOpen, setPartPickerOpen] = useState(false);
  const [delivering, setDelivering] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [leftOverWarning, setLeftOverWarning] = useState(false);

  // One amount per line: what the customer is charged. For anything bought for the
  // job (a part, an outside repair, tax) it is also what the shop pays, from cash or a bank.
  const emptyItem = {
    description: '',
    type: 'PART' as ServiceItemType,
    amount: 0,
    costFrom: 'CASH' as 'NONE' | 'CASH' | 'BANK',
    costShopAccountId: '',
  };
  const [newItem, setNewItem] = useState(emptyItem);
  const [payment, setPayment] = useState({
    amount: 0,
    paymentMethod: 'CASH' as PaymentMethod,
    shopAccountId: '',
    referenceNumber: '',
  });

  const job = useQuery({
    queryKey: ['service', serviceOrderId],
    queryFn: () => api.services.get({ serviceOrderId }),
  });

  const detail = job.data;
  const order = detail?.order;
  const editable = order ? order.status !== 'DELIVERED' && order.status !== 'CANCELLED' : false;
  const manage = can('services.manage');
  // Changing what is already on the order (diagnosis, removing a part).
  const edit = can('services.edit');

  // The customer may pay up to the estimate before the lines add up to it (the server allows the same).
  const payable = order ? Math.max(order.balance, order.estimatedCost - order.amountPaid) : 0;
  const paidOver = order ? order.amountPaid > order.finalCost : false;
  // Starts at what is left of the payment (or the estimate) after the lines, so keeping it as our charge is one click.
  const leftOver =
    order && order.finalCost > 0 ? Math.max(0, Math.max(order.amountPaid, order.estimatedCost) - order.finalCost) : 0;
  const [serviceCharge, setServiceCharge] = useState(0);
  useEffect(() => setServiceCharge(leftOver), [leftOver]);

  // Follow the server's diagnosis unless the user is mid-edit.
  useEffect(() => {
    if (order && diagnosis === '') setDiagnosis(order.diagnosis ?? '');
  }, [order?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const succeed = (message: string) => {
    setError(null);
    setInfo(message);
    void job.refetch();
    onChanged();
  };
  const fail = (fallback: string) => (err: unknown) => {
    setInfo(null);
    setError(err instanceof PosApiError ? err.message : fallback);
  };

  const saveDiagnosis = useMutation({
    mutationFn: () => {
      if (!order) throw new Error('not loaded');
      return api.services.update({
        id: order.id,
        deviceBrand: order.deviceBrand,
        deviceModel: order.deviceModel,
        imei: order.imei ?? undefined,
        serialNumber: order.serialNumber ?? undefined,
        problemDescription: order.problemDescription,
        initialCondition: order.initialCondition ?? undefined,
        diagnosis: diagnosis.trim() || undefined,
        estimatedCost: order.estimatedCost,
        expectedDate: order.expectedDate ?? undefined,
        notes: order.notes ?? undefined,
      });
    },
    onSuccess: () => succeed('Diagnosis saved.'),
    onError: fail('Unable to save the diagnosis.'),
  });

  const addItem = useMutation({
    mutationFn: (input: {
      productId?: string;
      description: string;
      quantity: number;
      sellingPrice: number;
      type: ServiceItemType;
      unitCost?: number;
      costFrom?: 'NONE' | 'CASH' | 'BANK';
      costShopAccountId?: string;
    }) =>
      api.services.addItem({
        serviceOrderId,
        productId: input.productId,
        description: input.description,
        quantity: input.quantity,
        unitCost: input.unitCost ?? 0,
        sellingPrice: input.sellingPrice,
        type: input.type,
        payCost: input.costFrom === 'CASH' || input.costFrom === 'BANK',
        costShopAccountId: input.costFrom === 'BANK' ? input.costShopAccountId : undefined,
      }),
    onSuccess: () => {
      setNewItem(emptyItem);
      succeed('Line added.');
    },
    onError: fail('Unable to add that line.'),
  });

  const removeItem = useMutation({
    mutationFn: (id: string) => api.services.removeItem({ id }),
    onSuccess: () => succeed('Line removed. Any parts have gone back into stock.'),
    onError: fail('Unable to remove that line.'),
  });

  const addPayment = useMutation({
    mutationFn: () =>
      api.services.addPayment({
        serviceOrderId,
        // What the customer handed over beyond what can be taken is change, not a payment.
        amount: Math.min(payment.amount, payable),
        paymentMethod: payment.paymentMethod,
        shopAccountId: payment.paymentMethod === 'CASH' ? undefined : payment.shopAccountId,
        referenceNumber: payment.referenceNumber.trim() || undefined,
        notes: undefined,
      }),
    onSuccess: () => {
      const change = payment.amount - payable;
      setPayment({ amount: 0, paymentMethod: 'CASH', shopAccountId: '', referenceNumber: '' });
      succeed(change > 0 ? `Payment recorded. Give ${money(change)} change.` : 'Payment recorded.');
    },
    onError: fail('Unable to record that payment.'),
  });

  const changeStatus = useMutation({
    mutationFn: (status: ServiceStatus) =>
      api.services.changeStatus({ serviceOrderId, status, note: undefined }),
    onSuccess: (result) =>
      succeed(`Job is now ${SERVICE_STATUS_LABELS[result.order.status].toLowerCase()}.`),
    onError: fail('Unable to change the status.'),
  });

  const printDoc = useMutation({
    mutationFn: (input: { kind: 'JOB_SHEET' | 'COMPLETION'; asPdf: boolean }) =>
      api.services.printDocument({
        serviceOrderId,
        kind: input.kind,
        asPdf: input.asPdf,
        silent: false,
        reprint: true,
      }),
    onSuccess: (result) =>
      setInfo(result.printed ? 'Sent to the printer.' : `Saved to ${result.path}`),
    onError: fail('Unable to produce that document.'),
  });

  const nextStatuses = order ? SERVICE_STATUS_TRANSITIONS[order.status] : [];

  return (
    <MovementDialog
      maxWidth="lg"
      onClose={onClose}
      icon={<BuildOutlinedIcon />}
      title={order ? order.serviceNumber : 'Service job'}
      subtitle={order ? `${order.customerName} · ${order.deviceBrand} ${order.deviceModel}` : undefined}
      badges={
        order && (
          <>
            <Chip size="small" color="primary" label={SERVICE_STATUS_LABELS[order.status]} />
            {order.balance > 0 && <Chip size="small" color="error" label={`${money(order.balance)} owing`} />}
          </>
        )
      }
    >

      <DialogContent dividers>
        {job.isLoading && <Typography color="text.secondary">Loading…</Typography>}

        {error && (
          <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError(null)}>
            {error}
          </Alert>
        )}
        {info && (
          <Alert severity="success" sx={{ mb: 2 }} onClose={() => setInfo(null)}>
            {info}
          </Alert>
        )}

        {detail && order && (
          <Stack spacing={2.5}>
            {/* Device and customer */}
            <Box
              sx={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
                gap: 2,
              }}
            >
              <Field label="Customer" value={order.customerName} />
              <Field label="Phone" value={order.customerPhone ?? '—'} />
              <Field label="Device" value={`${order.deviceBrand} ${order.deviceModel}`} />
              <Field label="IMEI" value={order.imei ?? '—'} mono />
              <Field label="Received" value={formatInstant(order.receivedDate)} />
              <Field
                label="Expected"
                value={order.expectedDate ? formatInstant(order.expectedDate) : 'To be advised'}
              />
            </Box>

            <Paper sx={{ p: 2, border: '1px solid', borderColor: 'divider' }}>
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                Reported fault
              </Typography>
              <Typography variant="body2" sx={{ whiteSpace: 'pre-line' }}>
                {order.problemDescription}
              </Typography>
              {order.initialCondition && (
                <>
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    sx={{ display: 'block', mt: 1.5 }}
                  >
                    Condition on arrival
                  </Typography>
                  <Typography variant="body2" sx={{ whiteSpace: 'pre-line' }}>
                    {order.initialCondition}
                  </Typography>
                </>
              )}
            </Paper>

            {/* Diagnosis */}
            <Stack direction="row" spacing={2} sx={{ alignItems: 'flex-start' }}>
              <TextField
                label="Diagnosis and work carried out"
                multiline
                minRows={2}
                value={diagnosis}
                onChange={(e) => setDiagnosis(e.target.value)}
                disabled={!editable || !edit}
                helperText="Prints on the completion receipt the customer takes away"
              />
              {editable && edit && (
                <Button
                  startIcon={<SaveIcon />}
                  onClick={() => saveDiagnosis.mutate()}
                  disabled={saveDiagnosis.isPending || diagnosis === (order.diagnosis ?? '')}
                  sx={{ mt: 0.25 }}
                >
                  Save
                </Button>
              )}
            </Stack>

            <Divider textAlign="left">
              <Typography variant="caption" color="text.secondary">
                Parts and labour
              </Typography>
            </Divider>

            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Item</TableCell>
                  <TableCell>Type</TableCell>
                  <TableCell align="right">Amount</TableCell>
                  <TableCell align="right" />
                </TableRow>
              </TableHead>
              <TableBody>
                {detail.items.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={4} align="center" sx={{ py: 2, color: 'text.secondary' }}>
                      Nothing added yet. Add the parts, outside repairs, tax and labour as the repair goes.
                    </TableCell>
                  </TableRow>
                )}
                {detail.items.map((item) => (
                  <TableRow key={item.id}>
                    <TableCell>
                      {item.description}
                      {(item.productId || item.costPaidFrom) && (
                        <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                          {item.productId
                            ? `from stock${item.quantity > 1 ? ` × ${item.quantity}` : ''}`
                            : `paid from ${item.costPaidFrom}`}
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell>
                      <Chip size="small" variant="outlined" label={SERVICE_ITEM_TYPE_LABELS[item.type]} />
                    </TableCell>
                    <TableCell align="right" sx={{ fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>
                      {money(item.total || item.unitCost * item.quantity)}
                    </TableCell>
                    <TableCell align="right">
                      {editable && edit && (
                        <Tooltip title="Remove (returns any part to stock)">
                          <IconButton
                            size="small"
                            onClick={() => removeItem.mutate(item.id)}
                            disabled={removeItem.isPending}
                          >
                            <DeleteOutlineIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>

            {editable && manage && (
              <Paper sx={{ p: 2, border: '1px solid', borderColor: 'divider' }}>
                <Stack direction={{ xs: 'column', md: 'row' }} spacing={2} sx={{ alignItems: 'flex-start' }}>
                  <Button variant="outlined" onClick={() => setPartPickerOpen(true)} sx={{ minWidth: 170 }}>
                    Add part from stock
                  </Button>

                  <Divider orientation="vertical" flexItem />

                  <TextField
                    label="Description"
                    value={newItem.description}
                    onChange={(e) => setNewItem((f) => ({ ...f, description: e.target.value }))}
                  />
                  <TextField
                    select
                    label="Type"
                    value={newItem.type}
                    onChange={(e) =>
                      setNewItem((f) => ({ ...f, type: e.target.value as ServiceItemType }))
                    }
                    sx={{ minWidth: 150 }}
                  >
                    <MenuItem value="PART">Part (bought in)</MenuItem>
                    <MenuItem value="OTHER">Outside repair / other</MenuItem>
                    <MenuItem value="TAX">Tax payment</MenuItem>
                    <MenuItem value="LABOR">Labour (our fee)</MenuItem>
                  </TextField>
                  <MoneyField
                    label="Amount"
                    value={newItem.amount}
                    onChange={(v) => setNewItem((f) => ({ ...f, amount: v }))}
                  />
                  {/* Labour is the shop's own fee: nothing is paid out for it. */}
                  {newItem.type !== 'LABOR' && (
                    <TextField
                      select
                      label="Paid from"
                      value={newItem.costFrom}
                      onChange={(e) =>
                        setNewItem((f) => ({ ...f, costFrom: e.target.value as typeof f.costFrom }))
                      }
                      sx={{ minWidth: 150 }}
                    >
                      <MenuItem value="CASH">Cash in hand</MenuItem>
                      <MenuItem value="BANK">Bank account</MenuItem>
                      <MenuItem value="NONE">Not paid yet</MenuItem>
                    </TextField>
                  )}
                  <Button
                    variant="contained"
                    startIcon={<AddIcon />}
                    onClick={() =>
                      addItem.mutate({
                        description: newItem.description.trim(),
                        quantity: 1,
                        sellingPrice: newItem.amount,
                        type: newItem.type,
                        unitCost: newItem.type === 'LABOR' ? 0 : newItem.amount,
                        costFrom: newItem.type === 'LABOR' ? 'NONE' : newItem.costFrom,
                        costShopAccountId: newItem.costShopAccountId,
                      })
                    }
                    disabled={
                      addItem.isPending ||
                      !newItem.description.trim() ||
                      newItem.amount <= 0 ||
                      (newItem.type !== 'LABOR' && newItem.costFrom === 'BANK' && !newItem.costShopAccountId)
                    }
                    sx={{ mt: 0.25 }}
                  >
                    Add
                  </Button>
                </Stack>
                {newItem.type !== 'LABOR' && newItem.costFrom === 'BANK' && (
                  <ShopAccountSelect
                    label="Paid from"
                    value={newItem.costShopAccountId}
                    onChange={(costShopAccountId) => setNewItem((f) => ({ ...f, costShopAccountId }))}
                    sx={{ mt: 1.5, maxWidth: 420 }}
                  />
                )}
                {newItem.type !== 'LABOR' && newItem.costFrom === 'CASH' && (
                  <Box sx={{ mt: 1.5, maxWidth: 420 }}>
                    <CashInHandBox />
                  </Box>
                )}
              </Paper>
            )}

            {/* Money */}
            <Stack direction={{ xs: 'column', md: 'row' }} spacing={3}>
              <Box sx={{ flex: 1 }}>
                <Typography variant="subtitle2" sx={{ mb: 1 }}>
                  Payments
                </Typography>
                {detail.payments.length === 0 && (
                  <Typography variant="body2" color="text.secondary">
                    Nothing taken yet.
                  </Typography>
                )}
                {detail.payments.map((p) => (
                  <Stack key={p.id} direction="row" spacing={1}>
                    <Typography variant="body2" sx={{ flexGrow: 1 }}>
                      {formatInstant(p.paymentDate)} ·{' '}
                      {PAYMENT_METHOD_LABELS[p.paymentMethod as PaymentMethod] ?? p.paymentMethod}
                      {p.isDeposit === 1 ? ' (deposit)' : p.amount < 0 ? ' (given back)' : ''}
                    </Typography>
                    <Typography variant="body2" sx={{ fontVariantNumeric: 'tabular-nums' }}>
                      {money(p.amount)}
                    </Typography>
                  </Stack>
                ))}

                {editable && manage && payable > 0 && (
                  <Stack direction="row" spacing={1} sx={{ mt: 2, alignItems: 'flex-start' }}>
                    <MoneyField
                      label="Take payment"
                      value={payment.amount}
                      onChange={(v) => setPayment((f) => ({ ...f, amount: v }))}
                      helperText={
                        payment.amount > payable
                          ? `Records ${money(payable)}. Change to give: ${money(payment.amount - payable)}`
                          : `Up to ${money(payable)}${payable > order.balance ? ' (the estimate)' : ''}`
                      }
                    />
                    <TextField
                      select
                      label="Paid by"
                      value={payment.paymentMethod === 'CASH' ? 'CASH' : 'BANK'}
                      onChange={(e) =>
                        setPayment((f) => ({
                          ...f,
                          paymentMethod: e.target.value === 'CASH' ? 'CASH' : 'BANK_TRANSFER',
                        }))
                      }
                      sx={{ minWidth: 120 }}
                    >
                      <MenuItem value="CASH">Cash</MenuItem>
                      <MenuItem value="BANK">Bank</MenuItem>
                    </TextField>
                    <Button
                      variant="contained"
                      onClick={() => addPayment.mutate()}
                      disabled={
                        addPayment.isPending ||
                        payment.amount <= 0 ||
                        (payment.paymentMethod !== 'CASH' && !payment.shopAccountId)
                      }
                      sx={{ mt: 0.25 }}
                    >
                      Record
                    </Button>
                  </Stack>
                )}
                {editable && manage && payable > 0 &&
                  (payment.paymentMethod !== 'CASH' ? (
                    <ShopAccountSelect
                      label="Received into"
                      value={payment.shopAccountId}
                      onChange={(shopAccountId) => setPayment((f) => ({ ...f, shopAccountId }))}
                      sx={{ mt: 1.5 }}
                    />
                  ) : (
                    <Box sx={{ mt: 1.5 }}>
                      <CashInHandBox />
                    </Box>
                  ))}
              </Box>

              <Box sx={{ flex: 1 }}>
                <Stack spacing={0.5}>
                  {/* The estimate is only what the customer was told; the lines are the real price. */}
                  <Row label="Estimate (told to customer)" value={money(order.estimatedCost)} />
                  <Divider sx={{ my: 0.5 }} />
                  <Row
                    label="Actual total"
                    value={order.finalCost > 0 ? money(order.finalCost) : 'Nothing added yet'}
                    bold
                  />
                  <Row label="Paid" value={money(order.amountPaid)} />
                  {order.finalCost === 0 ? (
                    order.estimatedCost > order.amountPaid && (
                      <Row
                        label="Owing on the estimate"
                        value={money(order.estimatedCost - order.amountPaid)}
                        bold
                        tone="error"
                      />
                    )
                  ) : order.balance > 0 ? (
                    <Row label="Still owing" value={money(order.balance)} bold tone="error" />
                  ) : order.amountPaid > order.finalCost ? (
                    <Row
                      label="Left over (given back on delivery unless kept below)"
                      value={money(order.amountPaid - order.finalCost)}
                      bold
                      tone="warning"
                    />
                  ) : (
                    <Row label="Settled" value={money(order.finalCost)} tone="success" />
                  )}
                  {editable && manage && (
                    <Stack direction="row" spacing={1} sx={{ alignItems: 'flex-start', pt: 1 }}>
                      <MoneyField
                        size="small"
                        label="Our service charges"
                        value={serviceCharge}
                        onChange={setServiceCharge}
                        helperText={
                          paidOver
                            ? 'Kept from the left over; added as a labour line'
                            : 'What is left of the estimate after the lines above; added as a labour line'
                        }
                        sx={{ flex: 1 }}
                      />
                      <Button
                        variant="outlined"
                        startIcon={<AddIcon />}
                        disabled={addItem.isPending || serviceCharge <= 0}
                        onClick={() =>
                          addItem.mutate({
                            description: 'Service charge',
                            quantity: 1,
                            sellingPrice: serviceCharge,
                            type: 'LABOR',
                          })
                        }
                        sx={{ mt: 0.25 }}
                      >
                        Add
                      </Button>
                    </Stack>
                  )}
                  {(order.finalCost > 0 || serviceCharge > 0) && (
                    // Includes the service charge typed above but not added yet.
                    <Row label="Our profit" value={money(order.finalCost - order.partsCost + serviceCharge)} />
                  )}
                </Stack>
              </Box>
            </Stack>

            {order.notes && (
              <Alert severity="info" sx={{ whiteSpace: 'pre-line' }}>
                {order.notes}
              </Alert>
            )}

            <Divider textAlign="left">
              <Typography variant="caption" color="text.secondary">
                Documents and status
              </Typography>
            </Divider>

            <Stack direction="row" spacing={1} sx={{ flexWrap: 'wrap', gap: 1 }}>
              <Button
                startIcon={<PrintIcon />}
                onClick={() => printDoc.mutate({ kind: 'JOB_SHEET', asPdf: false })}
                disabled={printDoc.isPending}
              >
                Job sheet
              </Button>
              <Button
                startIcon={<PrintIcon />}
                onClick={() => printDoc.mutate({ kind: 'COMPLETION', asPdf: false })}
                disabled={printDoc.isPending}
              >
                Completion receipt
              </Button>
              <Button
                startIcon={<PictureAsPdfIcon />}
                onClick={() => printDoc.mutate({ kind: 'COMPLETION', asPdf: true })}
                disabled={printDoc.isPending}
              >
                Save PDF
              </Button>
            </Stack>

            {manage && nextStatuses.length > 0 && (
              <Stack direction="row" spacing={1} sx={{ flexWrap: 'wrap', gap: 1 }}>
                {nextStatuses.map((next) => (
                  <Button
                    key={next}
                    variant={next === 'CANCELLED' ? 'outlined' : 'contained'}
                    color={next === 'CANCELLED' ? 'error' : next === 'DELIVERED' ? 'success' : 'primary'}
                    // Delivering and cancelling settle the money first, each in its own small dialog.
                    onClick={() =>
                      next === 'DELIVERED'
                        ? // A left over means no service charge was added; it would go back to the customer.
                          order.finalCost > 0 && paidOver
                          ? setLeftOverWarning(true)
                          : setDelivering(true)
                        : next === 'CANCELLED'
                          ? setCancelling(true)
                          : changeStatus.mutate(next)
                    }
                    disabled={changeStatus.isPending}
                  >
                    {next === 'CANCELLED' ? 'Cancel job' : `Mark ${SERVICE_STATUS_LABELS[next]}`}
                  </Button>
                ))}
              </Stack>
            )}

            {nextStatuses.length === 0 && (
              <Alert severity="info">
                This job is {SERVICE_STATUS_LABELS[order.status].toLowerCase()} and is now a closed
                record. Its documents can still be reprinted.
              </Alert>
            )}
          </Stack>
        )}
      </DialogContent>

      <DialogActions>
        <Button onClick={onClose}>Close</Button>
      </DialogActions>

      {leftOverWarning && order && (
        <Dialog open maxWidth="xs" fullWidth onClose={() => setLeftOverWarning(false)}>
          <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <WarningAmberIcon color="warning" />
            Service charge not added
          </DialogTitle>
          <DialogContent>
            <Alert severity="warning">
              The customer paid {money(order.amountPaid)}, but the job comes to {money(order.finalCost)}.{' '}
              <b>{money(order.amountPaid - order.finalCost)}</b> is left over and will be given back to the
              customer on delivery.
            </Alert>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 2 }}>
              Keep it as our service charge, or give it back and deliver.
            </Typography>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setLeftOverWarning(false)}>Go back</Button>
            <Button
              color="warning"
              onClick={() => {
                setLeftOverWarning(false);
                setDelivering(true);
              }}
            >
              Give back and deliver
            </Button>
            <Button
              variant="contained"
              disabled={addItem.isPending}
              onClick={() =>
                addItem.mutate(
                  {
                    description: 'Service charge',
                    quantity: 1,
                    sellingPrice: order.amountPaid - order.finalCost,
                    type: 'LABOR',
                  },
                  {
                    // Wait for the job to reload so the deliver dialog sees the new charge.
                    onSuccess: async () => {
                      await job.refetch();
                      setLeftOverWarning(false);
                      setDelivering(true);
                    },
                  },
                )
              }
            >
              Keep {money(order.amountPaid - order.finalCost)} and deliver
            </Button>
          </DialogActions>
        </Dialog>
      )}
      {delivering && detail && (
        <ServiceDeliverDialog
          detail={detail}
          onClose={() => setDelivering(false)}
          onDelivered={() => {
            setDelivering(false);
            succeed('Payment taken and the job is delivered.');
          }}
        />
      )}
      {cancelling && detail && (
        <ServiceCancelDialog
          detail={detail}
          onClose={() => setCancelling(false)}
          onCancelled={() => {
            setCancelling(false);
            succeed('Job cancelled.');
          }}
        />
      )}
      {partPickerOpen && (
        <ServicePartPicker
          onClose={() => setPartPickerOpen(false)}
          onPick={(product, quantity) => {
            setPartPickerOpen(false);
            addItem.mutate({
              productId: product.id,
              description: product.name,
              quantity,
              sellingPrice: product.sellingPrice,
              type: 'PART',
            });
          }}
        />
      )}
    </MovementDialog>
  );
}

function Field({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <Box>
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
        {label}
      </Typography>
      <Typography variant="body2" sx={{ fontWeight: 600, fontFamily: mono ? 'monospace' : undefined }}>
        {value}
      </Typography>
    </Box>
  );
}

function Row({
  label,
  value,
  bold,
  tone,
}: {
  label: string;
  value: string;
  bold?: boolean;
  tone?: 'error' | 'success' | 'warning';
}) {
  return (
    <Stack direction="row">
      <Typography variant="body2" color="text.secondary" sx={{ flexGrow: 1 }}>
        {label}
      </Typography>
      <Typography
        variant={bold ? 'subtitle1' : 'body2'}
        sx={{
          fontWeight: bold ? 700 : 400,
          fontVariantNumeric: 'tabular-nums',
          color: tone ? `${tone}.main` : 'inherit',
        }}
      >
        {value}
      </Typography>
    </Stack>
  );
}
