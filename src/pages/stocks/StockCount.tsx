import { useState } from 'react';
import {
  Alert,
  Box,
  Button,
  MenuItem,
  Paper,
  Snackbar,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { useMoneyFormatter } from '../../hooks/useSettings';
import { useAfterPaint } from '../../hooks/useAfterPaint';
import { historyTableSx } from '../../components/historyTableSx';
import { TableCardHeader } from '../../components/PageLayout';
import { PosApiError } from '@shared/errors';

const SHOWN = 100;

/**
 * Stock count: type or scan what is on the shelf, see what is missing or extra and what it
 * is worth, then set every counted product at once. Products left blank are not touched.
 */
export default function StockCount() {
  const money = useMoneyFormatter();
  const queryClient = useQueryClient();
  const [categoryId, setCategoryId] = useState('');
  const [search, setSearch] = useState('');
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [reason, setReason] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const categories = useQuery({ queryKey: ['categories'], queryFn: () => api.categories.list({ includeInactive: false }) });
  const painted = useAfterPaint();
  const sheet = useQuery({
    queryKey: ['stock-count', categoryId],
    queryFn: () => api.products.countSheet({ categoryId: categoryId || undefined }),
    enabled: painted,
  });
  const items = sheet.data ?? [];

  const needle = search.trim().toLowerCase();
  const filtered = needle
    ? items.filter((p) => `${p.name} ${p.sku} ${p.barcode ?? ''}`.toLowerCase().includes(needle))
    : items;

  const counted = items.filter((p) => counts[p.id] !== undefined);
  let missingQty = 0, missingValue = 0, extraQty = 0, extraValue = 0;
  for (const p of counted) {
    const diff = counts[p.id] - p.stockQuantity;
    if (diff < 0) { missingQty -= diff; missingValue -= diff * p.purchasePrice; }
    if (diff > 0) { extraQty += diff; extraValue += diff * p.purchasePrice; }
  }

  const setCount = (id: string, value: string) =>
    setCounts((all) => {
      const next = { ...all };
      if (value === '') delete next[id];
      else next[id] = Math.max(0, Math.floor(Number(value) || 0));
      return next;
    });

  // A scanner types the code and presses Enter: an exact barcode/SKU match adds one.
  const scan = () => {
    const code = search.trim().toLowerCase();
    const hit = items.find((p) => p.barcode?.toLowerCase() === code || p.sku.toLowerCase() === code);
    if (!hit) return;
    setCounts((all) => ({ ...all, [hit.id]: (all[hit.id] ?? 0) + 1 }));
    setNote(`${hit.name}: ${(counts[hit.id] ?? 0) + 1} counted`);
    setSearch('');
  };

  const apply = useMutation({
    mutationFn: () =>
      api.products.applyCount({
        reason,
        lines: counted.map((p) => ({ productId: p.id, counted: counts[p.id] })),
      }),
    onSuccess: ({ changed }) => {
      setCounts({});
      setReason('');
      setError(null);
      setNote(changed ? `Stock count saved. ${changed} product${changed === 1 ? '' : 's'} corrected.` : 'Stock count saved. Everything matched.');
      void queryClient.invalidateQueries();
    },
    onError: (err) => setError(err instanceof PosApiError ? err.message : 'Unable to save the stock count.'),
  });

  return (
    <Paper sx={historyTableSx}>
      <TableCardHeader
        title="Stock count"
        caption={`${counted.length} of ${items.length} products counted. Phones with IMEIs are not listed; they follow their serials. Blank rows are left as they are.`}
      >
        <Stack direction="row" spacing={2} useFlexGap sx={{ flexWrap: 'wrap', rowGap: 1, alignItems: 'center' }}>
          <TextField
            select
            label="Category"
            value={categoryId}
            onChange={(e) => setCategoryId(e.target.value)}
            sx={{ minWidth: 220 }}
          >
            <MenuItem value="">All products</MenuItem>
            {(categories.data ?? []).map((c) => (
              <MenuItem key={c.id} value={c.id} sx={{ pl: 2 + c.depth * 2 }}>
                {c.name}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            label="Scan or search"
            placeholder="Scan a barcode to add one, or type to find"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') scan();
            }}
            sx={{ flex: '1 1 260px', maxWidth: 420 }}
          />
        </Stack>
      </TableCardHeader>

      {sheet.isError && <Alert severity="error">Unable to load the products to count.</Alert>}

      <TableContainer sx={{ maxHeight: 520 }}>
        <Table size="small" stickyHeader>
          <TableHead>
            <TableRow>
              <TableCell>Product</TableCell>
              <TableCell align="right">Expected</TableCell>
              <TableCell align="right" sx={{ width: 130 }}>Counted</TableCell>
              <TableCell align="right">Difference</TableCell>
              <TableCell align="right">Value</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {!sheet.isLoading && filtered.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} align="center" sx={{ py: 5, color: 'text.secondary' }}>
                  {needle ? 'No product matches that.' : 'No products to count here.'}
                </TableCell>
              </TableRow>
            )}
            {filtered.slice(0, SHOWN).map((p) => {
              const value = counts[p.id];
              const diff = value === undefined ? null : value - p.stockQuantity;
              const tone = !diff ? 'text.secondary' : diff < 0 ? 'error.main' : 'success.main';
              return (
                <TableRow key={p.id} hover>
                  <TableCell>
                    {p.name}
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                      {p.barcode ?? p.sku}
                    </Typography>
                  </TableCell>
                  <TableCell align="right">{p.stockQuantity}</TableCell>
                  <TableCell align="right">
                    {/* Plain input: hundreds of MUI TextFields made the tab slow to open. */}
                    <Box
                      component="input"
                      type="number"
                      min={0}
                      aria-label={`Counted ${p.name}`}
                      value={value ?? ''}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) => setCount(p.id, e.target.value)}
                      sx={{
                        width: 90,
                        p: 0.75,
                        textAlign: 'right',
                        font: 'inherit',
                        color: 'text.primary',
                        bgcolor: 'background.paper',
                        border: 1,
                        borderColor: 'divider',
                        borderRadius: 1,
                        '&:focus': { outline: 2, outlineColor: 'primary.main', outlineStyle: 'solid', borderColor: 'transparent' },
                      }}
                    />
                  </TableCell>
                  <TableCell align="right" sx={{ color: tone, fontWeight: diff ? 700 : 400 }}>
                    {diff === null ? '—' : diff > 0 ? `+${diff}` : diff}
                  </TableCell>
                  <TableCell align="right" sx={{ color: tone }}>
                    {diff ? money(diff * p.purchasePrice) : '—'}
                  </TableCell>
                </TableRow>
              );
            })}
            {filtered.length > SHOWN && (
              <TableRow>
                <TableCell colSpan={5} align="center" sx={{ color: 'text.secondary' }}>
                  Showing {SHOWN} of {filtered.length}. Pick a category or type to narrow the list.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </TableContainer>

      <Stack spacing={1.5} sx={{ p: 2 }}>
        {error && <Alert severity="error">{error}</Alert>}
        <Stack direction="row" spacing={3} useFlexGap sx={{ flexWrap: 'wrap' }}>
          <Typography sx={{ color: 'error.main', fontWeight: 600 }}>
            Missing: {missingQty} · {money(missingValue)}
          </Typography>
          <Typography sx={{ color: 'success.main', fontWeight: 600 }}>
            Extra: {extraQty} · {money(extraValue)}
          </Typography>
          <Typography sx={{ fontWeight: 700 }}>Net: {money(extraValue - missingValue)}</Typography>
        </Stack>
        <Stack direction="row" spacing={2} useFlexGap sx={{ flexWrap: 'wrap', alignItems: 'center' }}>
          <TextField
            label="Reason"
            placeholder="e.g. Month-end count, front shelf"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            sx={{ flex: '1 1 260px', maxWidth: 420 }}
          />
          <Button
            variant="contained"
            disabled={apply.isPending || counted.length === 0 || !reason.trim()}
            onClick={() => apply.mutate()}
          >
            {apply.isPending ? 'Saving…' : `Apply count (${counted.length})`}
          </Button>
          {counted.length > 0 && (
            <Button onClick={() => setCounts({})} disabled={apply.isPending}>
              Clear counts
            </Button>
          )}
        </Stack>
      </Stack>
      <Snackbar open={!!note} autoHideDuration={3000} onClose={() => setNote(null)} message={note} />
    </Paper>
  );
}
