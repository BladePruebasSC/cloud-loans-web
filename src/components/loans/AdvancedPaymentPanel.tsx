// ============================================================================
// PAGO AVANZADO — abonar a varias cuotas en una sola operación
// ============================================================================
// El modo normal de `PaymentForm` cobra SIEMPRE la cuota más antigua pendiente. Cuando un
// cliente llega con dinero para varias cuotas, el empleado tenía que registrar un pago por
// cuota y adivinar el reparto. Aquí elige las cuotas, escribe el monto total y ve exactamente
// a dónde va cada peso antes de guardar.
//
// Se registra UN PAGO POR CUOTA, cada uno con su `due_date`. Es la forma que el resto del
// sistema espera (mora, antigüedad e informes agrupan los pagos por `due_date`) y hace que el
// historial diga a qué cuota o cargo fue cada abono.

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/hooks/useAuth';
import { toast } from 'sonner';
import { describeSupabaseError } from '@/utils/supabaseErrors';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NumberInput } from '@/components/ui/number-input';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';
import { Badge } from '@/components/ui/badge';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { AlertTriangle, Loader2, Wallet } from 'lucide-react';
import { formatCurrency } from '@/lib/utils';
import { formatDateStringForSantoDomingo, getCurrentDateStringForSantoDomingo } from '@/utils/dateUtils';
import {
  allocateAmountToInstallments, computeInstallmentDues, countToCoverAmount, pendingForCount,
  type DueRow,
} from '@/utils/installmentDues';
import type { AdvancedReceiptData, ReceiptCompany } from '@/utils/advancedPaymentReceipt';
import {
  computeDiscount, describeDiscount, discountFields, insertPaymentsWithDiscount, netToCollect,
  splitDiscount, type DiscountMode,
} from '@/utils/paymentDiscount';
import {
  buildIndefiniteInterestResolver, regularPaidForResolver, type CapitalPaymentLike,
} from '@/utils/indefiniteInterest';
import { getFirstDueDateIso } from '@/utils/frequencyUtils';
import { shouldSettleLoan } from '@/utils/loanSettlement';
import { getLoanBalanceBreakdown } from '@/utils/loanBalanceBreakdown';

interface Props {
  loanId: string;
  clientName?: string;
  /**
   * Se llama al terminar de registrar, con el recibo listo para imprimir.
   *
   * El recibo NO se muestra desde aquí: este panel lo desmonta cualquier padre en cuanto el
   * pago termina (`PaymentForm` sale del modo avanzado, `LoanDetailsView` cierra el
   * formulario), y con él se iría el diálogo antes de poder imprimir. Quien recibe esto lo
   * muestra y decide cuándo dar el pago por cerrado.
   */
  onRegistered: (receipt: AdvancedReceiptData) => void;
  onCancel: () => void;
}

const PAYMENT_METHODS = [
  { value: 'cash', label: 'Efectivo' },
  { value: 'bank_transfer', label: 'Transferencia' },
  { value: 'check', label: 'Cheque' },
  { value: 'card', label: 'Tarjeta' },
  { value: 'other', label: 'Otro' },
];

const round2 = (v: number) => Math.round((Number(v) || 0) * 100) / 100;

export const AdvancedPaymentPanel = ({ loanId, clientName, onRegistered, onCancel }: Props) => {
  const { user, companyId } = useAuth();
  const today = useMemo(() => getCurrentDateStringForSantoDomingo(), []);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [rows, setRows] = useState<DueRow[]>([]);
  /** Motivo por el que no se pudieron leer las cuotas. Distinto de "no hay cuotas". */
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Un indefinido nunca queda saldado por cobrar cuotas: siempre hay un período devengándose. */
  const [isIndefiniteLoan, setIsIndefiniteLoan] = useState(false);
  /** La fila del préstamo tal cual, para decidir si este cobro lo deja saldado. */
  const [loanRowForSettlement, setLoanRowForSettlement] = useState<Record<string, unknown> | null>(null);
  // La selección es UN SOLO NÚMERO: cuántas de las cuotas más antiguas entran en el pago.
  //
  // Antes eran tres listas (marcadas a mano, arrastradas por el monto y desmarcadas), y con
  // ellas se podía elegir la 1, la 4 y la 8 dejando huecos. Una deuda se salda por orden de
  // antigüedad —las cuotas viejas son las que generan mora—, así que la selección tiene que
  // ser un tramo consecutivo. Con un contador no existe siquiera un estado que represente un
  // hueco: la regla no se valida, se hace imposible de romper.
  const [selectedCount, setSelectedCount] = useState(0);
  const [amount, setAmount] = useState<number>(0);
  const [amountTouched, setAmountTouched] = useState(false);
  const [method, setMethod] = useState('cash');
  // DESCUENTO del pago avanzado (2026-09-22)
  const [discountMode, setDiscountMode] = useState<DiscountMode>('percent');
  const [discountValue, setDiscountValue] = useState('');
  const [discountReason, setDiscountReason] = useState('');
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');

  // Datos de cabecera del recibo (empresa y cliente). Se cargan junto con las cuotas para
  // tenerlos listos en el momento de imprimir.
  const [companySettings, setCompanySettings] = useState<ReceiptCompany | null>(null);
  const [loanInfo, setLoanInfo] = useState<{
    amount: number | null; interest_rate: number | null;
    client: { full_name: string | null; dni: string | null; phone: string | null } | null;
  } | null>(null);


  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [
        { data: installments, error: iErr },
        { data: payments, error: pErr },
        { data: loanRow },
        { data: settings },
        { data: capitalRows, error: cErr },
      ] = await Promise.all([
        supabase
          .from('installments')
          .select('id, installment_number, due_date, total_amount, principal_amount, interest_amount, paid_amount, is_paid')
          .eq('loan_id', loanId)
          .order('due_date', { ascending: true }),
        // `superseded_at` excluye los pagos anulados por una extensión de plazo: ya no se
        // aplican a ninguna cuota.
        supabase
          .from('payments')
          .select('amount, principal_amount, interest_amount, due_date, superseded_at')
          .eq('loan_id', loanId),
        supabase
          .from('loans')
          // `start_date`, `payment_frequency` y `amortization_type` hacen falta para reconstruir
          // los períodos de un préstamo INDEFINIDO: solo el primero existe en `installments`.
          // `status`, `late_fee_enabled` y `current_late_fee`, para saber si el cobro deja el
          // préstamo saldado (ver `loanSettlement`).
          .select('amount, interest_rate, start_date, payment_frequency, amortization_type, monthly_payment, status, late_fee_enabled, current_late_fee, term_months, client:client_id(full_name, dni, phone)')
          .eq('id', loanId)
          .maybeSingle(),
        companyId
          ? supabase.from('company_settings')
              .select('company_name, address, phone, tax_id')
              .eq('user_id', companyId).maybeSingle()
          : Promise.resolve({ data: null }),
        // Abonos a capital: en un indefinido cambian la cuota de los períodos siguientes.
        supabase
          .from('capital_payments')
          .select('amount, capital_before, capital_after, created_at')
          .eq('loan_id', loanId),
      ]);
      if (iErr) throw iErr;
      if (pErr) throw pErr;
      // Sin los abonos el panel sigue sirviendo (con la cuota de la fila guardada), así que un
      // fallo aquí se registra pero no bloquea el cobro.
      if (cErr) console.error('Error leyendo abonos a capital para el pago avanzado:', cErr);
      const abonos = (capitalRows || []) as CapitalPaymentLike[];

      setLoanRowForSettlement((loanRow as Record<string, unknown>) || null);

      if (loanRow) {
        // `client:client_id(...)` devuelve un objeto, pero según la relación puede llegar
        // como arreglo de uno: se normaliza para no depender de ese detalle.
        const rawClient = (loanRow as { client?: unknown }).client;
        const client = Array.isArray(rawClient) ? rawClient[0] : rawClient;
        setLoanInfo({
          amount: Number(loanRow.amount ?? 0) || null,
          interest_rate: Number(loanRow.interest_rate ?? 0) || null,
          client: client
            ? {
                full_name: (client as { full_name?: string }).full_name ?? null,
                dni: (client as { dni?: string }).dni ?? null,
                phone: (client as { phone?: string }).phone ?? null,
              }
            : null,
        });
      }
      setCompanySettings((settings ?? null) as ReceiptCompany | null);

      // En un préstamo INDEFINIDO solo existe la PRIMERA cuota en `installments`; el resto de
      // los períodos se generan al vuelo. Sin esta rejilla el panel enseñaba una sola cuota —o
      // ninguna, si esa estaba pagada— en préstamos que llevaban meses devengando interés.
      const isIndefinite = String((loanRow as any)?.amortization_type || '').toLowerCase() === 'indefinite';
      setIsIndefiniteLoan(isIndefinite);
      const frequency = String((loanRow as any)?.payment_frequency || 'monthly');
      const schedule = isIndefinite && (loanRow as any)?.start_date
        ? {
            startDate: String((loanRow as any).start_date),
            frequency,
            todayIso: today,
            periodInterest: Number((loanRow as any).monthly_payment) || undefined,
            // FALLO REPORTADO (2026-09-10): tras un abono a capital el panel seguía cobrando la
            // cuota VIEJA (4,500 en vez de 3,000): tomaba el interés de la única fila guardada,
            // que es la primera cuota y conserva el capital original. Con abonos, cada período
            // lleva la cuota que le corresponde por su fecha.
            // Y una cuota que ya estaba PAGADA cuando se hizo el abono conserva la suya: si se
            // recalcula, lo cobrado de más aparece como un sobrante en la cuota siguiente y el
            // panel pide menos de lo que toca (2026-10-20).
            interestForDue: abonos.length > 0
              ? buildIndefiniteInterestResolver({
                  amount: Number((loanRow as any).amount) || 0,
                  interestRate: Number((loanRow as any).interest_rate) || 0,
                  frequency,
                  currentInterest: Number((loanRow as any).monthly_payment) || 0,
                  capitalPayments: abonos,
                  firstDueIso: getFirstDueDateIso(
                    String((loanRow as any).start_date).split('T')[0], frequency,
                  ),
                  regularPaid: regularPaidForResolver(payments || [], installments || []),
                })
              : undefined,
          }
        : null;

      const dues = computeInstallmentDues(installments || [], payments || [], schedule)
        .filter(r => r.pending > 0.005);
      setRows(dues);
      setSelectedCount(0);
      setAmountTouched(false);
      setLoadError(null);
    } catch (error) {
      console.error('Error cargando cuotas para pago avanzado:', error);
      // NO se dibuja el estado "sin cuotas pendientes" cuando la carga falla. Son cosas
      // OPUESTAS y confundirlas es grave: el panel decía que el préstamo no debe nada
      // —en verde, como un préstamo saldado— cuando en realidad no había podido leerlo.
      // Un cobrador puede dar por cobrado a un cliente que sigue debiendo.
      setLoadError(describeSupabaseError(error, 'No se pudieron cargar las cuotas del préstamo'));
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, [loanId, companyId, today]);

  useEffect(() => { load(); }, [load]);

  const selectedRows = useMemo(
    () => rows.slice(0, selectedCount),
    [rows, selectedCount],
  );
  const selectedPending = useMemo(
    () => pendingForCount(rows, selectedCount),
    [rows, selectedCount],
  );
  /** Tope real: no se puede cobrar más que esto. */
  const totalPending = useMemo(
    () => round2(rows.reduce((s, r) => s + r.pending, 0)),
    [rows],
  );

  // Los dos sentidos de la misma relación, y solo uno activo a la vez según quién mande:
  //   · marcando cuotas  -> el monto sigue a la selección
  //   · escribiendo      -> la selección sigue al monto
  // `amountTouched` decide cuál. Son excluyentes, así que no se realimentan.

  useEffect(() => {
    if (!amountTouched) setAmount(selectedPending);
  }, [selectedPending, amountTouched]);

  // Escribir un monto mayor al de una cuota arrastra las siguientes: "la cuota es 10,000 y el
  // cliente trae 12,000" salda la primera y abona 2,000 a la segunda.
  useEffect(() => {
    if (!amountTouched) return;
    setSelectedCount(countToCoverAmount(rows, amount));
  }, [amountTouched, amount, rows]);

  const allocation = useMemo(
    () => allocateAmountToInstallments(selectedRows, amount),
    [selectedRows, amount],
  );

  /** Descuento sobre lo que se va a aplicar a las cuotas. */
  const discount = useMemo(
    () => computeDiscount(discountMode, discountValue, allocation.applied),
    [discountMode, discountValue, allocation.applied],
  );

  /**
   * Pulsar la fila `index` significa "pagar HASTA aquí": entran ella y todas las anteriores.
   * Volver a pulsar una ya incluida corta la selección justo antes.
   *
   * Devuelve el mando al clic: si el empleado venía de escribir un monto, a partir de ahora
   * el monto vuelve a seguir a la selección. Sin esto, el efecto de arriba recalcularía el
   * contador desde el monto y deshacía el clic en el acto.
   */
  const selectUpTo = (index: number) => {
    setAmountTouched(false);
    setSelectedCount(index < selectedCount ? index : index + 1);
  };

  const clearSelection = () => {
    setSelectedCount(0);
    setAmountTouched(false);
  };

  /** Marca las N cuotas más antiguas. */
  const selectOldest = (n: number) => {
    setSelectedCount(Math.min(n, rows.length));
    setAmountTouched(false);
  };

  const handleSubmit = async () => {
    if (allocation.allocations.length === 0) {
      toast.error('Selecciona al menos una cuota y escribe un monto mayor a 0');
      return;
    }
    if (allocation.leftover > 0.005) {
      toast.error(
        `Sobran ${formatCurrency(allocation.leftover)}: no quedan más cuotas donde aplicarlos. ` +
        'Baja el monto — no se puede cobrar más de lo que se debe.'
      );
      return;
    }
    if (!companyId) {
      toast.error('No se pudo determinar la empresa');
      return;
    }

    if (discount.error) {
      toast.error(discount.error);
      return;
    }

    setSaving(true);
    try {
      const nowIso = new Date().toISOString();
      // El descuento se reparte entre las cuotas cobradas, proporcional a cada monto: cada pago
      // guarda su parte y la suma cuadra exacta con lo que se perdonó.
      const discountParts = splitDiscount(allocation.allocations.map(a => a.applied), discount.amount);
      const paymentRows = allocation.allocations.map((a, i) => ({
        loan_id: loanId,
        amount: a.applied,
        ...discountFields(discountParts[i] || 0, discount.percentage, discountReason),
        principal_amount: a.principal,
        interest_amount: a.interest,
        late_fee: 0,
        due_date: a.row.dueDate,
        payment_date: today,
        payment_time_local: nowIso,
        payment_timezone: 'America/Santo_Domingo',
        payment_method: method,
        reference_number: reference || null,
        notes: [
          notes,
          `Pago avanzado: ${a.row.isCharge ? `cargo #${a.row.installmentNumber}` : `cuota #${a.row.installmentNumber}`}` +
          ` (${a.settles ? 'saldada' : 'abono parcial'})`,
        ].filter(Boolean).join(' — '),
        // El sistema solo usa 'completed' / 'pending' en `payments.status` (ver PaymentForm):
        // un abono parcial queda 'pending', igual que en el flujo normal.
        status: a.settles ? 'completed' : 'pending',
        created_by: user?.id || companyId,
        company_id: companyId,
      }));

      // Si la base todavía no tiene las columnas del descuento, el pago se guarda sin él.
      const { error: payError, discountSaved } = await insertPaymentsWithDiscount(supabase as any, paymentRows);
      if (payError) throw payError;
      if (discount.amount > 0.005 && !discountSaved) {
        toast.warning('El pago se registró, pero el descuento no se pudo guardar: falta aplicar la migración de descuentos.');
      }

      // Reflejar el estado en `installments`. Los triggers recalculan el balance del préstamo;
      // `is_paid` lo mantiene la aplicación, igual que el flujo normal.
      //
      // `paid_amount` SOLO se escribe en cargos: es el único caso en que el resto del sistema lo
      // mantiene (`PaymentActions` lo recalcula solo para cargos al borrar un pago). Escribirlo en
      // una cuota regular dejaría un valor que nadie actualiza y que luego se leería como pagado.
      for (const a of allocation.allocations) {
        // Un período generado de un indefinido no tiene fila que actualizar: el pago queda
        // registrado con su `due_date` y de ahí lo lee el resto del sistema.
        if (a.row.isVirtual) continue;

        const update: {
          paid_amount?: number; is_paid?: boolean; paid_date?: string; late_fee_paid?: number;
        } = {};
        if (a.row.isCharge) update.paid_amount = round2(a.row.paid + a.applied);
        if (a.settles) {
          update.is_paid = true;
          update.paid_date = today;
          update.late_fee_paid = 0;
        }
        if (Object.keys(update).length === 0) continue;

        const { error: instError } = await supabase.from('installments').update(update).eq('id', a.row.id);
        if (instError) console.error(`Error actualizando cuota ${a.row.installmentNumber}:`, instError);
      }

      // Dar tiempo a los triggers antes de leer el estado final del préstamo.
      await new Promise(r => setTimeout(r, 400));

      // EL BALANCE QUE QUEDA, y si el préstamo quedó saldado.
      //
      // Las dos cosas salen de la misma cuenta que enseñan las pantallas
      // (`computeLoanBalanceBreakdown`: el dinero reparte en cascada entre las cuotas). Antes se
      // miraba `loans.remaining_balance` —la columna que calcula la base con su propia fórmula:
      // en un préstamo a plazo fijo con abono a capital restaba el abono dos veces, el saldo
      // llegaba a 0 con cuotas por cobrar y el préstamo quedaba "pagado"— y además se exigía que
      // ESTE cobro cubriera todo lo pendiente, así que un préstamo terminado en dos cobros no se
      // cerraba nunca. Un indefinido sigue sin saldarse solo.
      const prestamoParaSaldar = { ...(loanRowForSettlement as any), id: loanId };
      const saldoFinal = await getLoanBalanceBreakdown(supabase as any, prestamoParaSaldar);
      const balanceAfter = saldoFinal.fromFallback ? null : round2(saldoFinal.totalBalance);

      const quedoSaldado = !isIndefiniteLoan && !saldoFinal.fromFallback && shouldSettleLoan({
        loan: prestamoParaSaldar,
        breakdown: saldoFinal,
        // Este panel no cobra mora; si la columna dice que queda alguna, el préstamo no se
        // cierra aquí (se cerrará desde Detalles, que sí calcula la mora al día).
        pendingLateFee: Number(prestamoParaSaldar?.current_late_fee) || 0,
      });
      if (quedoSaldado) {
        const { error: cierreError } = await supabase
          .from('loans').update({ status: 'paid' }).eq('id', loanId);
        if (cierreError) console.error('No se pudo marcar el préstamo como completado:', cierreError);
      }

      const settled = allocation.allocations.filter(a => a.settles).length;
      const partial = allocation.allocations.length - settled;
      toast.success(
        `${formatCurrency(allocation.applied)} registrados: ` +
        `${settled} ${settled === 1 ? 'cuota saldada' : 'cuotas saldadas'}` +
        (partial > 0 ? ` y ${partial} con abono parcial` : '')
      );

      // Se arma el recibo ANTES de recargar: `allocation` se recalcula al refrescar las
      // cuotas y se perdería el detalle de lo que se acaba de cobrar.
      const receipt: AdvancedReceiptData = {
        receiptNumber: (crypto.randomUUID?.() ?? String(Date.now())).slice(0, 8).toUpperCase(),
        company: companySettings,
        client: {
          full_name: loanInfo?.client?.full_name ?? clientName ?? null,
          dni: loanInfo?.client?.dni ?? null,
          phone: loanInfo?.client?.phone ?? null,
        },
        loan: { amount: loanInfo?.amount ?? null, interest_rate: loanInfo?.interest_rate ?? null },
        paymentDate: today,
        paymentMethodLabel: PAYMENT_METHODS.find(m => m.value === method)?.label ?? method,
        reference: reference || null,
        notes: notes || null,
        allocations: allocation.allocations.map(a => ({
          installmentNumber: a.row.installmentNumber,
          isCharge: a.row.isCharge,
          dueDate: a.row.dueDate,
          total: a.row.total,
          previouslyPaid: a.row.paid,
          applied: a.applied,
          principal: a.principal,
          interest: a.interest,
          settles: a.settles,
          pendingAfter: round2(Math.max(0, a.row.pending - a.applied)),
        })),
        totalApplied: allocation.applied,
        totalPrincipal: round2(allocation.allocations.reduce((s, a) => s + a.principal, 0)),
        totalInterest: round2(allocation.allocations.reduce((s, a) => s + a.interest, 0)),
        discountAmount: discount.amount,
        discountPercentage: discount.percentage,
        discountReason: discountReason.trim() || null,
        balanceAfter,
        stillPending: allocation.shortfall,
      };

      window.dispatchEvent(new CustomEvent('installmentsUpdated', {
        detail: { loanId, source: 'AdvancedPaymentPanel' },
      }));

      // El recibo se entrega hacia arriba y allí se muestra: sobrevive a que este panel se
      // desmonte, que es justo lo que pasa al terminar el pago.
      onRegistered(receipt);
    } catch (error) {
      console.error('Error registrando el pago avanzado:', error);
      toast.error(error instanceof Error ? error.message : 'No se pudo registrar el pago');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-10 text-gray-500">
        <Loader2 className="h-4 w-4 animate-spin" /> Cargando cuotas pendientes…
      </div>
    );
  }

  // El error va ANTES que el estado vacío: si la carga falló no se sabe qué debe el cliente,
  // y decir "no debe nada" en verde sería afirmar lo contrario de lo que se sabe.
  if (loadError) {
    return (
      <div className="rounded-lg border border-red-200 bg-red-50 p-6 text-center">
        <p className="font-semibold text-red-800">No se pudieron leer las cuotas de este préstamo.</p>
        <p className="mt-1 text-sm text-red-700">{loadError}</p>
        <p className="mt-2 text-xs text-red-600">
          Esto NO significa que el préstamo esté saldado: no se pudo comprobar.
        </p>
        <div className="mt-3 flex justify-center gap-2">
          <Button variant="outline" onClick={() => load()}>Reintentar</Button>
          <Button variant="ghost" onClick={onCancel}>Volver</Button>
        </div>
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div className="rounded-lg border border-green-200 bg-green-50 p-6 text-center">
        <p className="font-semibold text-green-800">Este préstamo no tiene cuotas ni cargos pendientes.</p>
        <Button variant="outline" className="mt-3" onClick={onCancel}>Volver</Button>
      </div>
    );
  }

  const allocatedFor = (id: string) => allocation.allocations.find(a => a.row.id === id);

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-blue-200 bg-blue-50 p-3">
        <div className="flex items-start gap-2">
          <Wallet className="mt-0.5 h-4 w-4 shrink-0 text-blue-700" />
          <div className="text-sm text-blue-900">
            <p className="font-semibold">Pago avanzado{clientName ? ` — ${clientName}` : ''}</p>
            <p className="text-xs text-blue-800">
              Escribe el monto total que entrega el cliente y las cuotas se marcan solas, de la más
              antigua en adelante: lo que sobre de una cuota se abona a la siguiente como pago
              parcial. O pulsa una cuota para pagar <strong>hasta</strong> ella. Abajo ves a qué
              cuota va cada peso antes de guardar.
            </p>
            <p className="mt-1 text-xs text-blue-700">
              Las cuotas se pagan por orden de antigüedad, sin saltarse ninguna: no se puede
              abonar la 4 dejando pendientes la 2 y la 3.
            </p>
          </div>
        </div>
      </div>

      {/* Atajos */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-gray-500">Selección rápida:</span>
        {[1, 2, 3].filter(n => n <= rows.length).map(n => (
          <Button key={n} type="button" variant="outline" size="sm" onClick={() => selectOldest(n)}>
            {n === 1 ? 'La más antigua' : `${n} más antiguas`}
          </Button>
        ))}
        {rows.length > 3 && (
          <Button type="button" variant="outline" size="sm" onClick={() => selectOldest(rows.length)}>
            Todas ({rows.length})
          </Button>
        )}
        {selectedCount > 0 && (
          <Button type="button" variant="ghost" size="sm" onClick={clearSelection}>
            Limpiar
          </Button>
        )}
      </div>

      {/* Lista de cuotas pendientes */}
      <div className="max-h-72 overflow-y-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-gray-50 text-xs uppercase text-gray-600">
            <tr>
              <th className="w-10 px-2 py-2"></th>
              <th className="px-2 py-2 text-left">Cuota</th>
              <th className="px-2 py-2 text-left">Vence</th>
              <th className="px-2 py-2 text-right">Total</th>
              <th className="px-2 py-2 text-right">Pagado</th>
              <th className="px-2 py-2 text-right">Pendiente</th>
              <th className="px-2 py-2 text-right">Este pago</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => {
              // La selección es un tramo desde la más antigua, así que estar marcada es
              // exactamente estar dentro de ese tramo.
              const checked = index < selectedCount;
              const alloc = allocatedFor(row.id);
              const overdue = row.dueDate < today;
              return (
                <tr
                  key={row.id}
                  className={`border-t cursor-pointer ${checked ? 'bg-blue-50' : 'hover:bg-gray-50'}`}
                  onClick={() => selectUpTo(index)}
                  title={checked ? 'Quitar de aquí en adelante' : 'Pagar hasta esta cuota'}
                >
                  <td className="px-2 py-2" onClick={(e) => e.stopPropagation()}>
                    <Checkbox checked={checked} onCheckedChange={() => selectUpTo(index)} />
                  </td>
                  <td className="px-2 py-2">
                    <div className="flex items-center gap-1.5">
                      <span className="font-medium">#{row.installmentNumber}</span>
                      {row.isCharge
                        ? <Badge variant="outline" className="border-amber-300 bg-amber-50 text-[10px] text-amber-700">Cargo</Badge>
                        : <span className="text-xs text-gray-500">Cuota</span>}
                    </div>
                  </td>
                  <td className="px-2 py-2">
                    <div className="flex items-center gap-1.5">
                      <span>{formatDateStringForSantoDomingo(row.dueDate)}</span>
                      {overdue && <Badge variant="destructive" className="text-[10px]">Vencida</Badge>}
                    </div>
                  </td>
                  <td className="px-2 py-2 text-right text-gray-600">{formatCurrency(row.total)}</td>
                  <td className="px-2 py-2 text-right text-green-700">
                    {row.paid > 0 ? formatCurrency(row.paid) : '—'}
                  </td>
                  <td className="px-2 py-2 text-right font-semibold text-red-600">{formatCurrency(row.pending)}</td>
                  <td className="px-2 py-2 text-right">
                    {alloc ? (
                      <div>
                        <div className="font-semibold text-blue-700">{formatCurrency(alloc.applied)}</div>
                        <div className={`text-[10px] ${alloc.settles ? 'text-green-700' : 'text-amber-700'}`}>
                          {alloc.settles ? 'queda saldada' : 'abono parcial'}
                        </div>
                        {amountTouched && (
                          <div className="text-[10px] text-gray-500">añadida por el monto</div>
                        )}
                      </div>
                    ) : <span className="text-gray-300">—</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Monto y desglose */}
      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-3">
          <div>
            <Label htmlFor="adv-amount">Monto total a pagar</Label>
            <NumberInput
              id="adv-amount"
              step="0.01"
              value={amount || ''}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                setAmountTouched(true);
                setAmount(parseFloat(e.target.value) || 0);
              }}
              placeholder="0.00"
            />
            <p className="mt-1 text-xs text-gray-500">
              Escribe cualquier monto: las cuotas se marcan solas hasta cubrirlo.
              {' '}Pendiente total del préstamo: <strong>{formatCurrency(totalPending)}</strong>.
              {amountTouched && (
                <button
                  type="button"
                  className="ml-2 text-blue-600 underline"
                  onClick={clearSelection}
                >
                  reiniciar
                </button>
              )}
            </p>
          </div>

          <div>
            <Label>Método de pago</Label>
            <Select value={method} onValueChange={setMethod}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {PAYMENT_METHODS.map(m => <SelectItem key={m.value} value={m.value}>{m.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>

          <div>
            <Label htmlFor="adv-ref">Número de referencia (opcional)</Label>
            <Input id="adv-ref" value={reference} onChange={e => setReference(e.target.value)} placeholder="Comprobante, cheque…" />
          </div>

          <div>
            <Label htmlFor="adv-notes">Notas (opcional)</Label>
            <Textarea id="adv-notes" rows={2} value={notes} onChange={e => setNotes(e.target.value)} />
          </div>

          {/* DESCUENTO (2026-09-22): las cuotas se acreditan completas y el cliente entrega menos.
              Se reparte entre las cuotas cobradas, proporcional a cada monto. */}
          <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <Label className="text-emerald-900">Descuento (opcional)</Label>
              <Select value={discountMode} onValueChange={(v) => setDiscountMode(v as DiscountMode)}>
                <SelectTrigger className="w-[130px] bg-white"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="percent">Porcentaje %</SelectItem>
                  <SelectItem value="amount">Monto RD$</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <NumberInput
                step="0.01"
                min="0"
                max={discountMode === 'percent' ? '100' : undefined}
                value={discountValue}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDiscountValue(e.target.value)}
                placeholder={discountMode === 'percent' ? '0%' : '0.00'}
              />
              <Input
                value={discountReason}
                onChange={e => setDiscountReason(e.target.value)}
                placeholder="Motivo (opcional)"
              />
            </div>
            {discount.error && <p className="text-xs font-medium text-red-600">{discount.error}</p>}
            {discount.amount > 0.005 && (
              <p className="text-xs text-emerald-800">
                Descuento <strong>{formatCurrency(discount.amount)}</strong>
                {discount.percentage ? ` (${discount.percentage}%)` : ''} · el cliente entrega{' '}
                <strong>{formatCurrency(netToCollect(allocation.applied, discount.amount))}</strong>
              </p>
            )}
          </div>
        </div>

        <div className="space-y-3">
          <div className="rounded-lg border bg-gray-50 p-3">
            <p className="mb-2 text-sm font-semibold text-gray-800">Resumen</p>
            <div className="space-y-1.5 text-sm">
              <div className="flex justify-between">
                <span className="text-gray-600">Cuotas seleccionadas</span>
                <span className="font-semibold">{selectedRows.length}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-600">Se aplicará</span>
                <span className="font-semibold text-blue-700">{formatCurrency(allocation.applied)}</span>
              </div>
              {discount.amount > 0.005 && (
                <>
                  <div className="flex justify-between">
                    <span className="text-gray-600">{describeDiscount(discount.amount, discount.percentage)}</span>
                    <span className="font-semibold text-emerald-700">−{formatCurrency(discount.amount)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-600">El cliente entrega</span>
                    <span className="font-semibold">{formatCurrency(netToCollect(allocation.applied, discount.amount))}</span>
                  </div>
                </>
              )}
              <div className="flex justify-between">
                <span className="text-gray-600">Quedan saldadas</span>
                <span className="font-semibold text-green-700">
                  {allocation.allocations.filter(a => a.settles).length}
                </span>
              </div>
              <div className="flex justify-between border-t pt-1.5">
                <span className="text-gray-600">Capital</span>
                <span>{formatCurrency(round2(allocation.allocations.reduce((s, a) => s + a.principal, 0)))}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-600">Interés</span>
                <span>{formatCurrency(round2(allocation.allocations.reduce((s, a) => s + a.interest, 0)))}</span>
              </div>
              {allocation.shortfall > 0.005 && (
                <div className="flex justify-between border-t pt-1.5">
                  <span className="text-gray-600">Quedará pendiente</span>
                  <span className="font-semibold text-amber-700">{formatCurrency(allocation.shortfall)}</span>
                </div>
              )}
            </div>
          </div>

          {allocation.leftover > 0.005 && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <div>
                Sobran <strong>{formatCurrency(allocation.leftover)}</strong>: no quedan más
                cuotas donde aplicarlos. Baja el monto — no se puede cobrar más de lo que se
                debe.
              </div>
            </div>
          )}

          <div className="rounded-lg border border-gray-200 bg-white p-3 text-xs text-gray-600">
            Este modo cobra <strong>cuotas y cargos</strong>. La <strong>mora</strong> se cobra desde el
            modo normal, que la calcula y distribuye cuota por cuota.
          </div>
        </div>
      </div>

      <div className="flex justify-end gap-2 border-t pt-3">
        <Button type="button" variant="outline" onClick={onCancel} disabled={saving}>Cancelar</Button>
        <Button
          type="button"
          onClick={handleSubmit}
          disabled={saving || allocation.allocations.length === 0 || allocation.leftover > 0.005}
        >
          {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          Registrar {formatCurrency(allocation.applied)}
        </Button>
      </div>

    </div>
  );
};

export default AdvancedPaymentPanel;
