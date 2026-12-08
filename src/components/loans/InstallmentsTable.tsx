import React, { useState, useEffect, useMemo } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { supabase } from '@/integrations/supabase/client';
import { 
  Calendar, 
  DollarSign, 
  CheckCircle, 
  Clock, 
  AlertTriangle,
  Eye,
  X,
  RefreshCw
} from 'lucide-react';
import { toast } from 'sonner';
import { formatCurrencyNumber } from '@/lib/utils';
import { formatDateStringForSantoDomingo, getCurrentDateInSantoDomingo } from '@/utils/dateUtils';
import { buildIndefiniteInterestResolver, resolveIndefiniteCapital, type CapitalPaymentLike } from '@/utils/indefiniteInterest';
import { interleaveCapitalPayments, type CapitalPaymentEntry } from '@/utils/capitalPaymentRows';
import { allocatePaymentsToPeriods, isChargePayment, splitChargeAndRegularPayments } from '@/utils/chargeAwarePayments';
import { installmentProgress } from '@/utils/installmentProgress';
import { computeLoanBalanceBreakdown } from '@/utils/loanBalanceBreakdown';
import { chargeRowKey, chargeSequenceByRow, installmentSequenceByRow } from '@/utils/loanChargeRows';
import { getInstallmentLabel, getInstallmentsLabel } from '@/utils/frequencyUtils';
import { describeDueDiscount, discountsByDueDateSplit } from '@/utils/paymentDiscount';
import { PiggyBank } from 'lucide-react';

interface Installment {
  id: string;
  loan_id: string;
  installment_number: number;
  due_date: string;
  amount: number;
  // CORRECCIÓN (auditoría 2026-08-28): faltaba `total_amount`, que es la columna AUTORITATIVA
  // del monto de la cuota en la tabla `installments` (el resto del sistema usa
  // `total_amount ?? amount`). El componente ya la leía en varios sitios; sin declararla,
  // TypeScript la marcaba como error y cualquier acceso quedaba sin verificación de tipos.
  total_amount?: number;
  principal_amount: number;
  interest_amount: number;
  late_fee_paid: number;
  is_paid: boolean;
  is_settled?: boolean;
  paid_date?: string;
  created_at: string;
  updated_at: string;
  // Extras para UI (especialmente en préstamos indefinidos con pagos parciales)
  paid_amount?: number;
  remaining_amount?: number;
  expected_amount?: number;
  is_partial?: boolean;
}

interface InstallmentsTableProps {
  loanId: string;
  isOpen: boolean;
  onClose: () => void;
}

const isChargeInstallment = (inst: {
  interest_amount?: number;
  principal_amount?: number;
  total_amount?: number;
  amount?: number;
}) => {
  const interest = Math.abs(Number(inst?.interest_amount || 0));
  const principalAmt = Number(inst?.principal_amount || 0);
  const total = Number(inst?.total_amount ?? inst?.amount ?? principalAmt);
  return interest < 0.01 && principalAmt > 0 && Math.abs(principalAmt - total) < 0.01;
};

const formatInstallmentLabel = (
  installment: Installment & { charge_sequence?: number; cuota_sequence?: number },
  isIndefinite: boolean,
) => {
  // Un cargo es un cargo, sea cual sea su razón: "Cargo por Penalización" es solo el nombre de
  // una de las razones, no lo convierte en la PENALIDAD del préstamo (2026-10-14).
  if (isChargeInstallment(installment)) {
    return `Cargo #${installment.charge_sequence || 1}`;
  }
  if (isIndefinite) return `#${installment.installment_number}/X`;
  // El número que se enseña es la POSICIÓN entre las cuotas, no el de la base: los cargos gastan
  // números de la misma secuencia y, tras una extensión, las cuotas nuevas salían numeradas por
  // encima de ellos ("1, 2, 3, 4, 5, 6, 9, 10") (2026-12-08).
  return `#${installment.cuota_sequence || installment.installment_number}`;
};

export const InstallmentsTable: React.FC<InstallmentsTableProps> = ({ 
  loanId, 
  isOpen, 
  onClose 
}) => {
  const [installments, setInstallments] = useState<Installment[]>([]);
  const [loading, setLoading] = useState(false);
  const [loanInfo, setLoanInfo] = useState<any>(null);
  const [totalPaidFromPayments, setTotalPaidFromPayments] = useState(0);
  const [capitalPayments, setCapitalPayments] = useState<any[]>([]);
  const [allPayments, setAllPayments] = useState<any[]>([]);
  /**
   * Descuentos por fecha de vencimiento: la cuota se acreditó COMPLETA y parte se perdonó, así
   * que la tabla lo dice (monto y porcentaje) en vez de dejar la cuota como si se hubiera
   * cobrado entera en efectivo (2026-10-01).
   *
   * Separado en cargo/cuota: un cargo vence casi siempre el mismo día que una cuota, y el
   * descuento de uno salía TAMBIÉN en la fila del otro (el mismo "Descuento RD$280.00 (7.78%)"
   * repetido en "Cargo #1" y en la cuota 1/X).
   */
  const discountByDue = useMemo(() => discountsByDueDateSplit(allPayments || []), [allPayments]);

  /** El descuento que le toca a la fila: del cargo si es un cargo, de la cuota si no. */
  const rowDiscount = (inst: Installment & { amount?: number }) => {
    const due = String(inst?.due_date || '').split('T')[0];
    return (isChargeInstallment(inst) ? discountByDue.charges : discountByDue.regular).get(due);
  };


  useEffect(() => {
    if (isOpen && loanId) {
      fetchData();
      
      // Suscribirse a cambios en la tabla de pagos y cuotas
      const paymentsChannel = supabase
        .channel(`installments-payments-${loanId}`)
        .on('postgres_changes', 
          { 
            event: '*', 
            schema: 'public', 
            table: 'payments',
            filter: `loan_id=eq.${loanId}`
          }, 
          (payload) => {
            console.log('🔔 Cambio detectado en pagos:', payload);
            // Refrescar datos después de un pequeño delay para asegurar que la BD se actualizó
            setTimeout(() => {
              fetchData();
            }, 500);
          }
        )
        .on('postgres_changes',
          {
            event: '*',
            schema: 'public',
            table: 'installments',
            filter: `loan_id=eq.${loanId}`
          },
          (payload) => {
            setTimeout(() => {
              fetchData();
            }, 500);
          }
        )
        .on('postgres_changes',
          {
            event: '*',
            schema: 'public',
            table: 'loans',
            filter: `id=eq.${loanId}`
          },
          (payload) => {
            setTimeout(() => {
              fetchData();
            }, 500);
          }
        )
        .subscribe();

      // Escuchar evento personalizado para refrescar después de abono a capital
      const handleInstallmentsUpdated = (event: CustomEvent) => {
        if (event.detail?.loanId === loanId) {
          setTimeout(() => {
            fetchData();
          }, 500);
        }
      };

      window.addEventListener('installmentsUpdated', handleInstallmentsUpdated as EventListener);

      return () => {
        supabase.removeChannel(paymentsChannel);
        window.removeEventListener('installmentsUpdated', handleInstallmentsUpdated as EventListener);
      };
    }
  }, [isOpen, loanId]);

  // Función para refrescar los datos
  const refreshData = () => {
    fetchData();
  };

  const fetchData = async () => {
    setLoading(true);
    try {
      // Primero obtener la información del préstamo para saber si es indefinido
      const loanInfoResult = await supabase
        .from('loans')
        .select(`
          id,
          amount,
          remaining_balance,
          monthly_payment,
          interest_rate,
          term_months,
          status,
          start_date,
          first_payment_date,
          payment_frequency,
          amortization_type,
          total_amount,
          clients:client_id (
            full_name,
            dni
          )
        `)
        .eq('id', loanId)
        .single();

      if (loanInfoResult.error) throw loanInfoResult.error;

      const loanInfo = loanInfoResult.data;
      const isIndefinite = (loanInfo?.amortization_type || '').toLowerCase() === 'indefinite';

      // Para préstamos indefinidos, necesitamos la línea de tiempo de abonos a capital
      // y los pagos con due_date para no "partir" pagos históricos cuando cambia el interés.
      const { data: capitalPaymentsDataRaw, error: capitalPaymentsError } = await supabase
        .from('capital_payments')
        .select('id, amount, capital_before, capital_after, keep_installments, adjustment_reason, created_at')
        .eq('loan_id', loanId)
        .order('created_at', { ascending: true });

      if (capitalPaymentsError) {
        console.error('Error obteniendo abonos a capital:', capitalPaymentsError);
      }
      setCapitalPayments(capitalPaymentsDataRaw || []);
      
      // CORRECCIÓN: Para préstamos indefinidos, obtener TODAS las cuotas (incluyendo cargos)
      // Antes solo se obtenía 1 cuota, lo que excluía los cargos
      const installmentsQuery = supabase
        .from('installments')
        .select('*, is_settled, total_amount')
        .eq('loan_id', loanId)
        .order('due_date', { ascending: true })
        .order('installment_number', { ascending: true }); // Orden secundario por número de cuota
      
      const installmentsResult = await installmentsQuery;
      
      if (installmentsResult.error) throw installmentsResult.error;

      let data = installmentsResult.data || [];
      // Mapa due_date → total_amount original de BD (se popula en el loop de indefinidos)
      // Necesario para que getExpectedForDueDate use el monto actualizado por abono a capital
      const dbAmountByDueDate = new Map<string, number>();

      // Para préstamos indefinidos, separar cargos de cuotas regulares
      let chargesFromDB: typeof data = [];
      let regularInstallmentsFromDB: typeof data = [];
      if (isIndefinite) {
        chargesFromDB = data.filter(inst => {
          const isCharge = Math.abs((inst as any).interest_amount || 0) < 0.01 &&
                          (inst as any).principal_amount > 0 &&
                          Math.abs((inst as any).principal_amount - ((inst as any).total_amount || 0)) < 0.01;
          return isCharge;
        });
        regularInstallmentsFromDB = data.filter(inst => {
          const isCharge = Math.abs((inst as any).interest_amount || 0) < 0.01 &&
                          (inst as any).principal_amount > 0 &&
                          Math.abs((inst as any).principal_amount - ((inst as any).total_amount || 0)) < 0.01;
          return !isCharge;
        });
      }

      // Para préstamos indefinidos, generar cuotas dinámicamente basándose en el tiempo transcurrido
      if (isIndefinite && loanInfo) {
        // ✅ CORRECCIÓN: En INDEFINIDOS, calcular SIEMPRE desde start_date (no usar first_payment_date/next_payment_date),
        // para evitar fechas “clamp” (ej. 30-ene → 28-feb). Usamos overflow (30-ene + 1 mes = 02-mar).
        const firstPaymentDateStr = loanInfo.start_date?.split('T')[0];
        let firstPaymentDateBase: Date;
        // NOTA (auditoría de cálculos): se usa `new Date()` directamente en vez de
        // `getCurrentDateInSantoDomingo()` para el conteo de períodos, igual que en
        // loanBalanceBreakdown.ts (fuente de "Interés pend. hoy", ya validado). Mantener un único
        // punto de referencia de "hoy" entre los distintos cálculos de un préstamo evita que puedan
        // desalinearse entre sí por cualquier motivo (zona horaria del entorno, redondeo, etc.).
        const today = new Date();
        const frequency = loanInfo.payment_frequency || 'monthly';
        
        if (firstPaymentDateStr) {
          // CORRECCIÓN UTC-4: Parsear como fecha local para evitar problemas de zona horaria
          const [firstYear, firstMonth, firstDay] = firstPaymentDateStr.split('-').map(Number);
          // Usar new Date(year, month - 1, day) para crear fecha local (no UTC)
          firstPaymentDateBase = new Date(firstYear, firstMonth - 1, firstDay);
          
          // CORRECCIÓN: Si first_payment_date o next_payment_date es igual a start_date,
          // entonces calcular un mes después (la primera cuota debe ser un mes después de start_date)
          const startDateStr = loanInfo.start_date?.split('T')[0];
          if (startDateStr && firstPaymentDateStr === startDateStr) {
            // Si la fecha es igual a start_date, calcular un mes después
            const [startYear, startMonth, startDay] = startDateStr.split('-').map(Number);
            const startDate = new Date(startYear, startMonth - 1, startDay);
            firstPaymentDateBase = new Date(startDate);
            
            switch (frequency) {
              case 'daily':
                firstPaymentDateBase.setDate(startDate.getDate() + 1);
                break;
              case 'weekly':
                firstPaymentDateBase.setDate(startDate.getDate() + 7);
                break;
              case 'biweekly':
                firstPaymentDateBase.setDate(startDate.getDate() + 14);
                break;
              case 'monthly':
              default:
                firstPaymentDateBase.setFullYear(startDate.getFullYear(), startDate.getMonth() + 1, startDate.getDate());
                break;
            }
          }
        } else {
          // Si no hay first_payment_date ni next_payment_date, calcular desde start_date
          const startDateStr = loanInfo.start_date?.split('T')[0];
          if (!startDateStr) return;
          
          const [startYear, startMonth, startDay] = startDateStr.split('-').map(Number);
          const startDate = new Date(startYear, startMonth - 1, startDay);
          firstPaymentDateBase = new Date(startDate);
          
          // Calcular la primera fecha de pago (un período después de start_date)
          switch (frequency) {
            case 'daily':
              firstPaymentDateBase.setDate(startDate.getDate() + 1);
              break;
            case 'weekly':
              firstPaymentDateBase.setDate(startDate.getDate() + 7);
              break;
            case 'biweekly':
              firstPaymentDateBase.setDate(startDate.getDate() + 14);
              break;
            case 'monthly':
            default:
              // Overflow intencional (30-ene + 1 mes => 02-mar)
              firstPaymentDateBase.setFullYear(startDate.getFullYear(), startDate.getMonth() + 1, startDate.getDate());
              break;
          }
        }
        
        if (firstPaymentDateBase) {
          // Obtener todos los pagos para determinar cuántas cuotas se han pagado
          const { data: allPayments, error: paymentsError } = await supabase
            .from('payments')
            .select('id, amount, principal_amount, interest_amount, payment_date, due_date')
            .eq('loan_id', loanId)
            .order('payment_date', { ascending: true });

          if (paymentsError) throw paymentsError;

          // Interés "actual" (para cuotas futuras sin pagos): usar monthly_payment si está alineado, sino calcularlo
          const interestPerPayment = (loanInfo.monthly_payment && loanInfo.monthly_payment > 0)
            ? Number(loanInfo.monthly_payment)
            : (Number(loanInfo.amount || 0) * (Number(loanInfo.interest_rate || 0) / 100));

          // Para indefinidos: mapear pagos de interés por due_date para respetar el historial
          // (ej: un pago de RD$50 con due_date 2026-02-16 debe quedarse como 50, aunque hoy el interés sea 25)
          const interestPaidByDueDate = new Map<string, { sum: number; firstPaidDate: string | null }>();
          let maxDueDateFromPayments: string | null = null;
          for (const p of allPayments || []) {
            const dueKey = (p as any).due_date ? String((p as any).due_date).split('T')[0] : null;
            if (!dueKey) continue;
            const interestField = Number((p as any).interest_amount) || 0;
            const amt = Number((p as any).amount) || 0;
            // ✅ En indefinidos, algunos pagos parciales pueden venir con interest_amount=0.
            // Tomar amount como interés cuando sea razonable.
            const paidInterest = interestField > 0.01 ? interestField : (amt > 0.01 && amt <= (interestPerPayment || 0) * 1.25 ? amt : 0);
            if (paidInterest <= 0) continue; // ignorar pagos de cargos
            const paymentDateKey = (p as any).payment_date ? String((p as any).payment_date).split('T')[0] : null;

            const prev = interestPaidByDueDate.get(dueKey);
            const nextSum = (prev?.sum || 0) + paidInterest;
            const nextPaidDate =
              !prev?.firstPaidDate || (paymentDateKey && paymentDateKey < prev.firstPaidDate)
                ? paymentDateKey
                : prev.firstPaidDate;
            interestPaidByDueDate.set(dueKey, { sum: nextSum, firstPaidDate: nextPaidDate });

            if (!maxDueDateFromPayments || dueKey > maxDueDateFromPayments) {
              maxDueDateFromPayments = dueKey;
            }
          }

          // Calcular cuántas cuotas deben existir: SOLO las que ya vencieron o vencen HOY.
          // CORRECCIÓN (auditoría de cálculos): antes esto se aproximaba con "días transcurridos / 30"
          // (diario/semanal/quincenal) o con diferencia de meses (mensual), y luego se le sumaba +1
          // "por si acaso". Ambas cosas causaban que SIEMPRE se generara una cuota extra cuya fecha de
          // vencimiento todavía no había llegado (ej: en un préstamo diario, la cuota de "mañana"
          // aparecía como pendiente desde HOY, antes de que mañana llegara). Ahora se cuenta período
          // por período de forma exacta (sin aproximaciones), frecuencia por frecuencia, deteniéndose
          // en cuanto la fecha calculada supera a "hoy".
          const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
          const dateToKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          const addPeriodsToBase = (periods: number): Date => {
            const dt = new Date(firstPaymentDateBase);
            switch (frequency) {
              case 'daily':
                dt.setDate(firstPaymentDateBase.getDate() + periods);
                break;
              case 'weekly':
                dt.setDate(firstPaymentDateBase.getDate() + (periods * 7));
                break;
              case 'biweekly':
                dt.setDate(firstPaymentDateBase.getDate() + (periods * 14));
                break;
              case 'monthly':
              default:
                dt.setFullYear(firstPaymentDateBase.getFullYear(), firstPaymentDateBase.getMonth() + periods, firstPaymentDateBase.getDate());
                break;
            }
            return dt;
          };

          let monthsElapsed = 0;
          for (let n = 0; n < 100000; n++) { // safety cap, nunca debería alcanzarse
            const dueKey = dateToKey(addPeriodsToBase(n));
            if (dueKey > todayKey) break;
            monthsElapsed = n + 1;
          }
          // INDEFINIDOS: siempre debe existir al menos 1 cuota visible (la primera, aunque su fecha
          // de vencimiento sea futura, para que se vea "lo que viene" apenas se crea el préstamo).
          monthsElapsed = Math.max(1, monthsElapsed);

          // Y SIEMPRE debe haber una PRÓXIMA CUOTA QUE COBRAR (2026-09-08: "los préstamos
          // indefinidos ahora no generan la siguiente cuota").
          //
          // El conteo de arriba se detiene en HOY, que es lo correcto mientras quede algo
          // pendiente: la cuota de mañana no debe aparecer como pendiente hoy. Pero cuando el
          // cliente se pone al día —o paga por adelantado, como aquí, hasta un período que aún no
          // vence— no quedaba NINGUNA cuota, y un préstamo sin vencimiento se quedaba sin nada
          // que cobrar: 0 pendientes y la próxima fecha congelada.
          //
          // Solo se estira si TODO lo generado está pagado, y solo hasta el primer período sin
          // pagar: nunca se adelanta lo que viene mientras haya algo vencido por cobrar.
          const isPeriodFullyPaid = (dueKey: string) => {
            const paid = Number(interestPaidByDueDate.get(dueKey)?.sum || 0);
            return interestPerPayment > 0.01 && paid + 0.05 >= interestPerPayment;
          };
          let todoPagadoHastaHoy = true;
          for (let n = 0; n < monthsElapsed; n++) {
            if (!isPeriodFullyPaid(dateToKey(addPeriodsToBase(n)))) { todoPagadoHastaHoy = false; break; }
          }
          if (todoPagadoHastaHoy) {
            for (let n = monthsElapsed; n < monthsElapsed + 600; n++) { // tope de seguridad
              monthsElapsed = n + 1;
              if (!isPeriodFullyPaid(dateToKey(addPeriodsToBase(n)))) break;
            }
          }

          console.log('🔍 InstallmentsTable: Cálculo de cuotas para préstamo indefinido:', {
            loanId,
            finalMonthsElapsed: monthsElapsed,
            totalPayments: allPayments?.length || 0,
            interestPerPayment
          });
          
          // Generar cuotas dinámicamente
          const dynamicInstallments = [];
          
          // CORRECCIÓN: Usar la fecha calculada correctamente
          const firstPaymentDate = new Date(firstPaymentDateBase);
          
          // Generar cuotas hasta el mes actual
          for (let i = 1; i <= Math.max(1, monthsElapsed); i++) {
            const installmentDate = new Date(firstPaymentDate);
            
            // Calcular fecha según frecuencia
            // CORRECCIÓN: La cuota 1 debe usar la fecha base sin ajustar (i - 1 = 0)
            switch (frequency) {
              case 'daily':
                installmentDate.setDate(firstPaymentDate.getDate() + (i - 1));
                break;
              case 'weekly':
                installmentDate.setDate(firstPaymentDate.getDate() + ((i - 1) * 7));
                break;
              case 'biweekly':
                installmentDate.setDate(firstPaymentDate.getDate() + ((i - 1) * 14));
                break;
              case 'monthly':
              default:
                // Overflow intencional para mantener periodicidad real (30-ene => 02-mar, luego 02-abr, etc.)
                installmentDate.setFullYear(firstPaymentDate.getFullYear(), firstPaymentDate.getMonth() + (i - 1), firstPaymentDate.getDate());
                break;
            }
            
            // CORRECCIÓN UTC-4: Formatear fecha directamente sin usar toISOString()
            // para evitar problemas de zona horaria que cambian el día
            const year = installmentDate.getFullYear();
            const month = installmentDate.getMonth() + 1;
            const day = installmentDate.getDate();
            // Formatear directamente como YYYY-MM-DD sin conversión de zona horaria
            const formattedDate = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
            
            // Buscar cuota regular en BD (ignorar cargos: tienen fila propia y due_date distinto)
            const rawExisting = data.find(inst => inst.installment_number === i);
            const existingInstallment = rawExisting && isChargeInstallment(rawExisting) ? null : rawExisting;

            // Guardar total_amount original de BD para esta fecha calculada.
            // El handler de abono a capital actualiza total_amount en DB pero dynamicInstallments
            // lo sobreescribe con scheduledInterest; este mapa permite a getExpectedForDueDate
            // usar el monto actualizado y así reconocer pagos parciales como completos.
            if (existingInstallment) {
              const dbAmt = (existingInstallment as any).total_amount || existingInstallment.amount || 0;
              // Solo usar total_amount de BD si no excede el monto esperado actual (con pequeña tolerancia).
              // Si lo excede, significa que la BD tiene el monto mensual (incorrecto para préstamos
              // quincenal/semanal) y debe ignorarse para usar el monthly_payment correcto.
              if (dbAmt > 0.01 && dbAmt <= interestPerPayment * 1.05) {
                dbAmountByDueDate.set(formattedDate, dbAmt);
              }
            }

            // CORRECCIÓN: Para préstamos indefinidos, siempre usar la fecha calculada
            // para evitar usar fechas incorrectas guardadas en la BD
            const finalDueDate = formattedDate; // Siempre usar la fecha calculada correctamente
            
            const paidInfo = interestPaidByDueDate.get(finalDueDate);
            const paidAmt = Number(paidInfo?.sum || 0) || 0;
            const tol = 0.05;
            const isFullyPaid = !!paidInfo && interestPerPayment > 0.01 && (paidAmt + tol >= interestPerPayment);
            const isPartial = !!paidInfo && paidAmt > 0.01 && !isFullyPaid;
            const scheduledInterest = interestPerPayment; // ✅ siempre fijo por período

            dynamicInstallments.push({
              id: existingInstallment?.id || `dynamic-${i}`,
              loan_id: loanId,
              installment_number: i,
              due_date: finalDueDate,
              amount: scheduledInterest,
              // CORRECCIÓN: Para préstamos indefinidos, las cuotas normales (con interés) deben tener principal_amount = 0
              principal_amount: 0,
              interest_amount: scheduledInterest,
              late_fee_paid: existingInstallment?.late_fee_paid || 0,
              is_paid: isFullyPaid,
              is_settled: existingInstallment?.is_settled || false,
              paid_date: (isFullyPaid || isPartial) ? (paidInfo?.firstPaidDate || null) : null,
              created_at: existingInstallment?.created_at || new Date().toISOString(),
              updated_at: existingInstallment?.updated_at || new Date().toISOString(),
              total_amount: scheduledInterest
            });
          }
          
          // Agregar cargos de la BD como filas separadas (no comparten numeración con cuotas regulares)
          for (const charge of chargesFromDB) {
            const dueDate = charge.due_date?.split('T')[0] || charge.due_date;
            const chargeTotal = (charge as any).total_amount || charge.amount || charge.principal_amount || 0;
            const chargePaidAmount = (charge as any).paid_amount || 0;
            dynamicInstallments.push({
              id: charge.id,
              loan_id: loanId,
              installment_number: charge.installment_number,
              due_date: dueDate,
              amount: chargeTotal,
              principal_amount: charge.principal_amount || chargeTotal,
              interest_amount: 0,
              late_fee_paid: charge.late_fee_paid || 0,
              is_paid: charge.is_paid || false,
              is_settled: charge.is_settled || false,
              paid_date: charge.paid_date || null,
              created_at: charge.created_at || new Date().toISOString(),
              updated_at: charge.updated_at || new Date().toISOString(),
              total_amount: chargeTotal,
              paid_amount: chargePaidAmount,
              remaining_amount: Math.max(0, chargeTotal - chargePaidAmount)
            });
          }

          data = dynamicInstallments;
        }
      }

      // Establecer loanInfo inmediatamente para mostrar datos básicos
      setLoanInfo(loanInfo);

      // Usar loanInfo para los cálculos (ya tiene todos los campos necesarios)
      const loanData = {
        monthly_payment: loanInfo.monthly_payment,
        amount: loanInfo.amount,
        interest_rate: loanInfo.interest_rate
      };

      // Corregir los datos de las cuotas (solo en memoria, sin actualizar BD inmediatamente)
      const correctedInstallments = (data || []).map(installment => {
        // Usar total_amount de la BD como fuente de verdad para evitar problemas de redondeo
        const totalAmountFromDB = (installment as any).total_amount;
        let correctedAmount = totalAmountFromDB || installment.amount;
        let correctedPrincipal = installment.principal_amount;
        let correctedInterest = installment.interest_amount;

        // Si no hay total_amount en la BD, usar el amount o calcularlo
        if (!correctedAmount || correctedAmount === 0) {
          correctedAmount = loanData.monthly_payment;
        }

        // Verificar si es un cargo (cuando principal_amount es igual a total_amount y interest_amount es 0)
        // Los cargos no tienen interés, solo capital
        // CORRECCIÓN (auditoría de cálculos): antes se comparaba `correctedInterest === 0` con
        // igualdad estricta, mientras que el resto del sistema (isChargeInstallment más arriba,
        // installmentLateFeeCalculator.ts, loanBalanceBreakdown.ts) usa una tolerancia de 0.01.
        // Un valor con residuo de punto flotante (p.ej. 0.0000000001 en vez de 0 exacto) hacía que
        // esta cuota se clasificara como "cargo" en unas pantallas y como "cuota regular" en otras,
        // una de las causas de que las distintas tablas de amortización mostraran datos distintos.
        // Se reutiliza el mismo helper `isChargeInstallment` (con tolerancia) que usa el resto del
        // archivo, en vez de reimplementar la comparación de forma distinta aquí.
        const isCharge = isChargeInstallment({
                           interest_amount: correctedInterest,
                           principal_amount: correctedPrincipal,
                           total_amount: correctedAmount
                         });

        // Si no es un cargo y no hay interés, calcularlo
        if (!isCharge && (!correctedInterest || correctedInterest === 0)) {
          correctedInterest = (loanData.amount * loanData.interest_rate) / 100;
        }

        // CORRECCIÓN: Para préstamos indefinidos, las cuotas normales (con interés) NO deben tener capital
        // Solo los cargos (sin interés) tienen capital
        if (!isCharge && String(loanInfo?.amortization_type || '').toLowerCase() === 'indefinite') {
          // Para préstamos indefinidos, las cuotas normales siempre tienen principal_amount = 0
          correctedPrincipal = 0;
        } else if (!isCharge && (!correctedPrincipal || correctedPrincipal === 0)) {
          // Para otros tipos de préstamos, calcular el capital normalmente
          correctedPrincipal = correctedAmount - correctedInterest;
        }
        
        // Si es un cargo, asegurar que el monto sea igual al capital y el interés sea 0
        if (isCharge) {
          correctedAmount = correctedPrincipal;
          correctedInterest = 0;
        }

        // CORRECCIÓN: Para préstamos indefinidos, el amount debe ser siempre principal + interés
        // No usar totalAmountFromDB si es indefinido porque puede estar desactualizado
        // Para otros tipos de préstamos, usar totalAmountFromDB si está disponible
        let finalAmount: number;
        if (String(loanInfo?.amortization_type || '').toLowerCase() === 'indefinite') {
          // Para indefinidos, calcular el amount como la suma de principal + interés
          finalAmount = correctedPrincipal + correctedInterest;
        } else {
          // Para otros tipos, usar total_amount de la BD si está disponible (evita problemas de redondeo)
          finalAmount = totalAmountFromDB || (correctedPrincipal + correctedInterest);
        }
        
        const finalPrincipal = isCharge ? correctedPrincipal : Math.round(correctedPrincipal * 100) / 100;
        const finalInterest = isCharge ? 0 : Math.round(correctedInterest * 100) / 100;

        return {
          ...installment,
          amount: finalAmount,
          principal_amount: finalPrincipal,
          interest_amount: finalInterest,
          // Asegurar que total_amount esté presente para el cálculo del total
          total_amount: totalAmountFromDB || finalAmount
        };
      });

      // Ordenar las cuotas por fecha de vencimiento (y por número de cuota como orden secundario)
      const sortedInstallments = correctedInstallments.sort((a, b) => {
        // Primero ordenar por fecha de vencimiento
        if (a.due_date && b.due_date) {
          const dateA = new Date(a.due_date);
          const dateB = new Date(b.due_date);
          const dateDiff = dateA.getTime() - dateB.getTime();
          if (dateDiff !== 0) {
            return dateDiff;
          }
        }
        // Si las fechas son iguales o no hay fecha, ordenar por número de cuota
        return a.installment_number - b.installment_number;
      });

      // Numerar los cargos (Cargo #1, #2, #3...) en TODOS los préstamos, no solo en los
      // indefinidos. Antes esto se hacía dentro del bloque de indefinidos, por lo que en un
      // préstamo a plazo fijo `charge_sequence` quedaba sin asignar y la tabla enseñaba
      // "Cargo #1" en todas las filas de cargo (2026-10-14). La numeración es la del util
      // compartido, la misma que usa el Estado de Cuenta.
      const chargeSequences = chargeSequenceByRow(sortedInstallments, isChargeInstallment);
      // Y las CUOTAS se numeran 1, 2, 3… entre ellas, saltándose los cargos: un cargo gasta un
      // número de la misma secuencia y, tras una extensión, las cuotas nuevas salían con el
      // número de la base ("…5, 6, 9, 10") (2026-12-08).
      const cuotaSequences = installmentSequenceByRow(sortedInstallments, isChargeInstallment);
      for (const inst of sortedInstallments) {
        const seq = chargeSequences.get(chargeRowKey(inst));
        if (seq) {
          (inst as Installment & { charge_sequence?: number }).charge_sequence = seq;
        }
        const cuotaSeq = cuotaSequences.get(chargeRowKey(inst));
        if (cuotaSeq) {
          (inst as Installment & { cuota_sequence?: number }).cuota_sequence = cuotaSeq;
        }
      }
      
      // Lista final que se mostrará en UI (puede diferir de lo que viene de BD, especialmente en indefinidos)
      let finalInstallmentsForUI = sortedInstallments;

      // CORRECCIÓN: Calcular dinámicamente qué cuotas están pagadas basándose en los pagos reales
      // Esto asegura que cuando se elimina un pago, las cuotas se actualicen correctamente
      const { data: allPaymentsForStatus, error: paymentsStatusError } = await supabase
        .from('payments')
        // `status` entra en la consulta para que un pago fallido no cobre nada: el reparto
        // compartido los deja fuera, pero solo si la columna viene.
        .select('id, principal_amount, interest_amount, payment_date, amount, due_date, late_fee, status')
        .eq('loan_id', loanId)
        .order('payment_date', { ascending: true });

      if (!paymentsStatusError && allPaymentsForStatus && (allPaymentsForStatus.length > 0 || isIndefinite)) {
        const isIndefinite = String(loanInfo?.amortization_type || '').toLowerCase() === 'indefinite';
        const sortedPayments = [...allPaymentsForStatus].sort((a, b) => 
          new Date(a.payment_date).getTime() - new Date(b.payment_date).getTime()
        );

        // Crear un mapa de cuotas por número para acceso rápido
        const installmentsMap = new Map();
        sortedInstallments.forEach(inst => {
          installmentsMap.set(inst.installment_number, inst);
        });

        // Para préstamos indefinidos, procesar primero cargos y luego cuotas regulares (igual que AccountStatement)
        if (isIndefinite) {
          // Crear un Set global para rastrear qué pagos (por ID) ya han sido asignados a cuotas
          const assignedPaymentIds = new Set<string>();
          
          // PRIMERO: Procesar TODOS los cargos
          const chargeInstallments: typeof sortedInstallments = [];
          for (const inst of sortedInstallments) {
            if (isChargeInstallment(inst)) {
              chargeInstallments.push(inst);
            }
          }

          chargeInstallments.sort((a, b) => {
            const da = (a.due_date || '').split('T')[0] || '';
            const db = (b.due_date || '').split('T')[0] || '';
            if (da !== db) return da.localeCompare(db);
            return (a.installment_number || 0) - (b.installment_number || 0);
          });
          // La numeración (`charge_sequence`) ya se asignó más arriba para todos los préstamos.

          // Procesar cada cargo
          for (const chargeInst of chargeInstallments) {
            const chargeTotal = chargeInst.total_amount || chargeInst.amount || chargeInst.principal_amount;
            const chargeDueDate = chargeInst.due_date?.split('T')[0];
            let accumulatedPrincipal = 0;

            // Buscar TODOS los pagos que correspondan a este cargo específico
            for (let pIdx = 0; pIdx < sortedPayments.length && accumulatedPrincipal < chargeTotal * 0.99; pIdx++) {
              const payment = sortedPayments[pIdx];
              
              // Si el pago ya fue asignado, saltarlo
              if (assignedPaymentIds.has(payment.id)) {
                continue;
              }
              
              const paymentDueDate = (payment.due_date as string)?.split('T')[0] || (payment.due_date as string);
              const hasNoInterest = (payment.interest_amount || 0) < 0.01;
              const reasonableAmount = (payment.principal_amount || payment.amount || 0) <= chargeTotal * 1.1;
              const paymentMatchesCharge = paymentDueDate === chargeDueDate && hasNoInterest && reasonableAmount;

              if (paymentMatchesCharge) {
                const paymentAmount = payment.principal_amount || payment.amount || 0;
                const remainingCharge = chargeTotal - accumulatedPrincipal;

                if (paymentAmount > 0 && paymentAmount <= remainingCharge * 1.1) {
                  assignedPaymentIds.add(payment.id);
                  accumulatedPrincipal += paymentAmount;

                  if (accumulatedPrincipal >= chargeTotal * 0.99) {
                    break;
                  }
                }
              }
            }

            // Marcar el cargo como pagado si se acumuló suficiente monto
            if (accumulatedPrincipal >= chargeTotal * 0.99) {
              chargeInst.is_paid = true;
              const paymentForCharge = sortedPayments.find(p => assignedPaymentIds.has(p.id) && (p.due_date as string)?.split('T')[0] === chargeDueDate);
              if (paymentForCharge) {
                chargeInst.paid_date = (paymentForCharge as any).payment_date?.split?.('T')[0] || (paymentForCharge as any).payment_date || null;
              }
            } else {
              chargeInst.is_paid = false;
              chargeInst.paid_date = null;
              // Actualizar paid_amount y remaining_amount desde los pagos reales (más preciso que el valor de BD)
              if (accumulatedPrincipal > 0.01) {
                (chargeInst as any).paid_amount = accumulatedPrincipal;
                (chargeInst as any).remaining_amount = Math.max(0, chargeTotal - accumulatedPrincipal);
              }
            }
          }

          // SEGUNDO: En indefinidos, mostrar 1 fila por cuota regular (por due_date).
          // Esto permite que una cuota de RD$500 pagada parcialmente se vea como “Parcial” y “Falta RD$250.00”.
          const round2 = (v: number) => Math.round(v * 100) / 100;
          // Usar monthly_payment si disponible: ya incorpora el factor de frecuencia (quincenal, semanal…).
          // Fallback a capital×tasa_mensual solo si monthly_payment no está definido.
          const interestPerPayment = (loanInfo?.monthly_payment && loanInfo.monthly_payment > 0)
            ? round2(Number(loanInfo.monthly_payment))
            : round2(((loanInfo?.amount || 0) * (loanInfo?.interest_rate || 0)) / 100);
          const nowIso = new Date().toISOString();

          // Conjunto de due_dates de cargos (evita mezclar pagos de cargos con cuotas regulares)
          const chargeDueDates = new Set<string>();
          for (const c of chargeInstallments) {
            const d = c.due_date?.split('T')[0];
            if (d) chargeDueDates.add(d);
          }

          // Pagos no asignados a cargos
          const unassignedPayments = sortedPayments.filter(p => !assignedPaymentIds.has(p.id));

          // Sumar pagos por due_date (cuotas regulares). Máximo aceptable = esperado vigente para esa fecha (ej. 5000 para cuota antigua)
          const getMaxAcceptableForDue = (due: string) => getExpectedForDueDate(due) * 1.25;

          // Sumar pagos por due_date (cuotas regulares)
          // ✅ Normalizar due_date inválido (< primera cuota real) hacia la cuota activa,
          // para evitar “28-feb” fantasma cuando la BD tiene next_payment_date clamp.
          const addPeriodIso = (iso: string, freq: string) => {
            const [yy, mm, dd] = String(iso || '').split('T')[0].split('-').map(Number);
            if (!yy || !mm || !dd) return iso;
            const base = new Date(yy, mm - 1, dd);
            const dt = new Date(base);
            switch (String(freq || 'monthly').toLowerCase()) {
              case 'daily':
                dt.setDate(dt.getDate() + 1);
                break;
              case 'weekly':
                dt.setDate(dt.getDate() + 7);
                break;
              case 'biweekly':
                dt.setDate(dt.getDate() + 14);
                break;
              case 'monthly':
              default:
                dt.setFullYear(dt.getFullYear(), dt.getMonth() + 1, dt.getDate());
                break;
            }
            const y = dt.getFullYear();
            const m = String(dt.getMonth() + 1).padStart(2, '0');
            const d = String(dt.getDate()).padStart(2, '0');
            return `${y}-${m}-${d}`;
          };

          const freq = String(loanInfo?.payment_frequency || 'monthly');
          const startIso = String(loanInfo?.start_date || '').split('T')[0] || '';
          const firstDueFromStart = startIso ? addPeriodIso(startIso, freq) : null;
          const tol = 0.05;

          // CARGO Y CUOTA EL MISMO DÍA (2026-10-01). Antes, cualquier fecha con un cargo se daba
          // por "del cargo": se saltaba la cuota regular de ese día y todo lo cobrado se contaba
          // al cargo, así que lo pagado de más desaparecía. Ahora los cargos cobran primero
          // —hasta lo que valen— y el resto es dinero de cuotas, que se reparte en cascada.
          const chargeTotalByDue = new Map<string, number>();
          for (const c of chargeInstallments) {
            const d = c.due_date?.split('T')[0];
            if (!d) continue;
            const total = Number(c.total_amount || c.amount || c.principal_amount || 0) || 0;
            chargeTotalByDue.set(d, round2((chargeTotalByDue.get(d) || 0) + total));
          }
          const { regular: regularPaidEntries } = splitChargeAndRegularPayments(
            unassignedPayments as any[], chargeTotalByDue,
          );

          // Monto de cuota vigente: la cuota que vence en (abono_date + 1 periodo) se pagó con capital anterior.
          // Así 5,000 pagado para vencimiento 18 mar (abono 18 feb) se muestra como 1 cuota de 5,000, no 2×2,500.
          // La regla vive en `buildIndefiniteInterestResolver` y es la MISMA del pago avanzado, la
          // mora y el balance: antes cada pantalla tenía su copia y el pago avanzado ninguna.
          //
          // Se arma DESPUÉS del reparto porque el resolutor necesita saber qué cuotas ya estaban
          // pagadas cuando se hizo cada abono: esas conservan su importe (2026-10-20).
          const interestForDueShared = buildIndefiniteInterestResolver({
            amount: Number(loanInfo?.amount || 0),
            interestRate: Number(loanInfo?.interest_rate || 0),
            frequency: String(loanInfo?.payment_frequency || 'monthly'),
            currentInterest: interestPerPayment,
            capitalPayments: (capitalPaymentsDataRaw || []) as CapitalPaymentLike[],
            firstDueIso: firstDueFromStart,
            regularPaid: regularPaidEntries,
          });
          const getExpectedForDueDate = (dueDate: string): number => {
            if (!dueDate) return interestPerPayment;
            // Con ABONOS manda la regla por fecha, no lo que quedó guardado en la fila: si el
            // abono no llegó a reescribirla, la tabla seguía pidiendo la cuota vieja.
            if ((capitalPaymentsDataRaw || []).length > 0) return interestForDueShared(dueDate);
            // Sin abonos, el total_amount de BD es el monto real de esa cuota.
            const dbAmt = dbAmountByDueDate.get(dueDate);
            if (dbAmt && dbAmt > 0.01) return dbAmt;
            return interestForDueShared(dueDate);
          };

          // Mora pagada por due_date (para mostrar en la columna "Mora Pagada")
          const lateFeePaidByDue = new Map<string, number>();
          for (const p of unassignedPayments) {
            const due = (p.due_date as string)?.split('T')[0] || null;
            if (!due) continue;
            const lf = Number((p as any).late_fee || 0) || 0;
            if (lf > 0.01) {
              lateFeePaidByDue.set(due, round2((lateFeePaidByDue.get(due) || 0) + lf));
            }
          }

          // Mostrar cada período como fila individual según el tiempo sin pagar.
          const todayIsoForRows = (() => {
            const d = new Date();
            return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          })();

          // Períodos: todos los vencidos hasta HOY y, además, los que el cliente ya pagó por
          // adelantado, más el próximo a cobrar (un indefinido nunca se queda sin cuota).
          const totalRegularPaid = round2(regularPaidEntries.reduce((s, e) => s + e.amount, 0));
          const periodDates: string[] = [];
          if (firstDueFromStart) {
            let cur = firstDueFromStart;
            let acumulado = 0;
            const MAX_PERIODS = 500;
            while (periodDates.length < MAX_PERIODS) {
              periodDates.push(cur);
              acumulado = round2(acumulado + getExpectedForDueDate(cur));
              if (cur > todayIsoForRows && acumulado >= totalRegularPaid - tol) break;
              cur = addPeriodIso(cur, freq);
            }
          }

          const { paidByPeriod } = allocatePaymentsToPeriods(
            periodDates.map(d => ({ dueDate: d, expected: getExpectedForDueDate(d) })),
            regularPaidEntries,
          );

          const regularInstallments: any[] = periodDates.map((cur, idx) => {
            const expected = getExpectedForDueDate(cur);
            const info = paidByPeriod.get(cur);
            const paid = round2(info?.paid || 0);
            const remaining = round2(Math.max(0, expected - paid));
            const isPaid = remaining <= 0.01 && paid > 0.01;
            const isPartial = !isPaid && paid > 0.01;

            return {
              id: `regular-${loanId}-${cur}`,
              loan_id: loanId,
              installment_number: idx + 1,
              due_date: cur,
              amount: expected,
              principal_amount: 0,
              interest_amount: expected,
              late_fee_paid: lateFeePaidByDue.get(cur) || 0,
              is_paid: isPaid,
              is_settled: false,
              paid_date: info?.lastPaidDate || null,
              created_at: nowIso,
              updated_at: nowIso,
              expected_amount: expected,
              paid_amount: paid,
              remaining_amount: remaining,
              is_partial: isPartial,
            };
          });

          console.log('[cuotas] indefinido:', {
            periodos: periodDates.length,
            pagadas: regularInstallments.filter(r => r.is_paid).length,
            dineroDeCuotas: totalRegularPaid,
            cargos: chargeInstallments.length,
          });

          finalInstallmentsForUI = [
            ...chargeInstallments,
            ...regularInstallments
          ].sort((a, b) => {
            const da = (a.due_date || '').split('T')[0] || '';
            const db = (b.due_date || '').split('T')[0] || '';
            if (da !== db) return da.localeCompare(db);
            const aIsCharge = isChargeInstallment(a);
            const bIsCharge = isChargeInstallment(b);
            if (aIsCharge !== bIsCharge) return aIsCharge ? -1 : 1;
            return (a.installment_number || 0) - (b.installment_number || 0);
          });
        } else {
          // Para préstamos no indefinidos, procesar primero cargos y luego cuotas regulares
          let paymentIndex = 0;
          let accumulatedPrincipal = 0;
          let accumulatedInterest = 0;

          // PRIMERO: Procesar TODOS los cargos (cada pago solo puede asignarse a un cargo)
          const chargeInstallments: typeof sortedInstallments = [];
          for (const inst of sortedInstallments) {
            // CORRECCIÓN (auditoría de cálculos): unificado con el helper `isChargeInstallment`
            // (tolerancia de 0.01) en vez de comparar `interest_amount === 0` con igualdad
            // estricta; ver nota detallada más arriba en este mismo archivo.
            const isCharge = isChargeInstallment(inst);
            if (isCharge) {
              chargeInstallments.push(inst);
            }
          }

          // CÓMO SE REPARTE LO COBRADO ENTRE UN CARGO Y LA CUOTA DEL MISMO DÍA (2026-11-30).
          //
          // Antes esto se decidía a tanteos: mismo día, sin interés y "monto razonable" (hasta un
          // 110% del cargo). Con eso, un cobro que pagaba el cargo Y ADEMÁS parte de la cuota no
          // se le acreditaba a ninguno de los dos —era "poco razonable" para el cargo y el cargo
          // se quedaba con el pago entero para la cuota—, y un cargo a medio pagar no decía
          // cuánto llevaba. El reparto es ahora el del util compartido, el mismo del estado de
          // cuenta: de cada fecha los CARGOS cobran primero, hasta lo que valen y nunca más, y
          // todo lo demás es dinero de cuotas.
          const chargeTotalByDue = new Map<string, number>();
          for (const c of chargeInstallments) {
            const d = c.due_date?.split('T')[0];
            if (!d) continue;
            const total = Number(c.total_amount ?? c.amount ?? c.principal_amount) || 0;
            chargeTotalByDue.set(d, round2((chargeTotalByDue.get(d) || 0) + total));
          }
          const repartoDelDia = splitChargeAndRegularPayments(sortedPayments as any, chargeTotalByDue);

          /** Lo que queda por repartir entre los cargos de cada fecha (van en orden). */
          const dineroDeCargoPorFecha = new Map(repartoDelDia.chargePaidByDue);
          /** Lo que le toca a las CUOTAS de cada fecha: lo cobrado menos lo que tomó el cargo. */
          const dineroDeCuotaPorFecha = new Map<string, number>();
          const primerCobroDeCuota = new Map<string, string | null>();
          for (const e of repartoDelDia.regular) {
            dineroDeCuotaPorFecha.set(e.dueDate, round2((dineroDeCuotaPorFecha.get(e.dueDate) || 0) + e.amount));
            if (!primerCobroDeCuota.has(e.dueDate)) primerCobroDeCuota.set(e.dueDate, e.paidDate);
          }

          // Los cargos ya vienen en orden (por fecha y por número), así que el primero de una
          // misma fecha cobra primero, como antes.
          for (const chargeInst of chargeInstallments) {
            const chargeTotal = round2(Number(chargeInst.total_amount ?? chargeInst.amount ?? chargeInst.principal_amount) || 0);
            const chargeDueDate = chargeInst.due_date?.split('T')[0] || '';
            const disponible = round2(dineroDeCargoPorFecha.get(chargeDueDate) || 0);
            const cobrado = round2(Math.min(disponible, chargeTotal));
            dineroDeCargoPorFecha.set(chargeDueDate, round2(Math.max(0, disponible - cobrado)));

            const estado = installmentProgress(chargeTotal, cobrado);
            chargeInst.is_paid = estado.isPaid;
            chargeInst.paid_amount = estado.paid;
            chargeInst.remaining_amount = estado.remaining;
            chargeInst.is_partial = estado.isPartial;

            if (cobrado > 0.01) {
              const paymentForCharge = sortedPayments.find(p => {
                const paymentDueDate = (p.due_date as string)?.split('T')[0] || (p.due_date as string);
                return paymentDueDate === chargeDueDate;
              });
              chargeInst.paid_date = paymentForCharge
                ? (paymentForCharge.payment_date?.split('T')[0] || paymentForCharge.payment_date || null)
                : null;
            } else {
              chargeInst.paid_date = null;
            }
          }

          // SEGUNDO: Procesar todas las cuotas regulares (excluyendo cargos)

          accumulatedPrincipal = 0;
          accumulatedInterest = 0;
          let firstPaymentDateForInstallment: string | null = null;
          paymentIndex = 0; // Resetear el índice para procesar desde el inicio

          for (const regularInst of sortedInstallments) {
            // Saltar si es un cargo (ya fue procesado)
            // CORRECCIÓN (auditoría de cálculos): unificado con el helper `isChargeInstallment`
            // (tolerancia de 0.01) en vez de comparar `interest_amount === 0` con igualdad
            // estricta; ver nota detallada más arriba en este mismo archivo.
            const isCharge = isChargeInstallment(regularInst);
            if (isCharge) {
              continue;
            }

            // CORRECCIÓN: Usar los valores reales de cada cuota (principal_amount e interest_amount)
            // no calcular promedios, para que coincida con AccountStatement
            const expectedPrincipal = regularInst.principal_amount || 0;
            const expectedInterest = regularInst.interest_amount || 0;

            // Resetear la fecha del primer pago para esta cuota
            firstPaymentDateForInstallment = null;

            // ✅ CORRECCIÓN: Determinar estado por `due_date` y MONTO pagado (no por splits guardados),
            // porque tras un abono a capital los splits viejos (principal/interest) pueden no coincidir.
            const round2 = (v: number) => Math.round((Number(v || 0) * 100)) / 100;
            const dueKey = regularInst.due_date?.split('T')[0] || regularInst.due_date;
            const expectedTotal = round2(
              Number(regularInst.total_amount ?? (regularInst.amount || (expectedPrincipal + expectedInterest))) || 0
            );

            let totalPaidForDue = 0;
            let firstPaidDate: string | null = null;
            if (dueKey) {
              // Lo que le entró a la cuota es lo cobrado ese día MENOS lo que se llevaron los
              // cargos de esa misma fecha. Antes se descartaba el pago ENTERO si algún cargo lo
              // había tomado, así que un cobro que pagaba el cargo y parte de la cuota no le
              // dejaba nada a la cuota.
              totalPaidForDue = round2(dineroDeCuotaPorFecha.get(dueKey) || 0);
              firstPaidDate = primerCobroDeCuota.get(dueKey) || null;
            }

            // LO ABONADO Y LO QUE FALTA (2026-11-30).
            //
            // PEDIDO: "la de ver cuotas, en pendientes, si había recibido un pago te decía
            // cuánto estaba pendiente con un color". Aquí solo se decidía `is_paid`, así que una
            // cuota con un abono salía "Pendiente", sin color y sin rastro de lo abonado: la
            // fila no decía ni cuánto entró ni cuánto falta. `paid_amount` de la base no sirve
            // para una cuota regular (esa columna solo la mantienen los cargos), así que las dos
            // cifras salen del mismo reparto con el que ya se decidía si estaba pagada.
            const estado = installmentProgress(expectedTotal, totalPaidForDue);
            regularInst.paid_amount = estado.paid;
            regularInst.remaining_amount = estado.remaining;
            regularInst.is_partial = estado.isPartial;

            if (estado.isPaid) {
              regularInst.is_paid = true;
              regularInst.paid_date = firstPaidDate;
            } else {
              regularInst.is_paid = false;
              // Una cuota a medias también se cobró un día: el estado dice "Parcial", así que la
              // fecha no se confunde con una cuota saldada.
              regularInst.paid_date = estado.isPartial ? firstPaidDate : null;
            }
          }
        }
      }

      // Establecer las cuotas inmediatamente para mostrar los datos
      setInstallments(finalInstallmentsForUI);

      // Abonos a capital ya se obtuvieron al inicio de fetchData()

      // Calcular el total pagado desde los pagos reales (no desde cuotas marcadas como pagadas)
      const { data: payments, error: paymentsError } = await supabase
        .from('payments')
        .select('id, amount, principal_amount, interest_amount, due_date, payment_date')
        .eq('loan_id', loanId)
        // Los pagos anulados por una extensión de plazo ya no se aplican a ninguna cuota: sumarlos
        // en "Total Pagado" inflaba la cifra y el total dejaba de cuadrar con las cuotas.
        .is('superseded_at', null)
        .order('payment_date', { ascending: true });

      if (!paymentsError && payments) {
        const totalPaid = payments.reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0);
        setTotalPaidFromPayments(totalPaid);
        setAllPayments(payments || []);
      } else {
        // Fallback: calcular desde cuotas pagadas si no hay pagos
        const totalPaid = correctedInstallments
          .filter(inst => inst.is_paid)
          .reduce((sum, inst) => sum + (inst.amount || 0), 0);
        setTotalPaidFromPayments(totalPaid);
        setAllPayments([]);
      }

      // Actualizar BD en segundo plano (no bloquea la UI)
      const needsUpdate = (data || []).some(inst => 
        !inst.amount || inst.amount === 0 || 
        !inst.principal_amount || inst.principal_amount === 0 || 
        !inst.interest_amount || inst.interest_amount === 0
      );

      if (needsUpdate) {
        // Hacer las actualizaciones en segundo plano sin bloquear
        setTimeout(async () => {
          const updates = [];
        for (let i = 0; i < (data || []).length; i++) {
          const originalInstallment = data[i];
          const correctedInstallment = correctedInstallments[i];
          
          if ((!originalInstallment.amount || originalInstallment.amount === 0) && 
              correctedInstallment.amount > 0) {
              updates.push(
                supabase
                .from('installments')
                .update({
                  amount: correctedInstallment.amount,
                  principal_amount: correctedInstallment.principal_amount,
                  interest_amount: correctedInstallment.interest_amount
                })
                  .eq('id', originalInstallment.id)
              );
            }
          }
          // Ejecutar todas las actualizaciones en paralelo
          if (updates.length > 0) {
            await Promise.all(updates);
            }
        }, 0);
      }
    } catch (error) {
      console.error('Error fetching installments:', error);
      toast.error('Error al cargar las cuotas');
    } finally {
      setLoading(false);
    }
  };


  const getStatusBadge = (installment: Installment) => {
    // Si la cuota está marcada como saldada (pero no pagada individualmente), mostrar "Saldada"
    // Esto tiene prioridad sobre is_paid porque indica que fue saldada en una negociación
    if (installment.is_settled && !installment.is_paid) {
      return (
        <Badge variant="secondary" className="bg-blue-100 text-blue-800">
          <CheckCircle className="h-3 w-3 mr-1" />
          Saldada
        </Badge>
      );
    }

    // Si la cuota está marcada como pagada (y no está saldada), mostrar "Pagada"
    if (installment.is_paid) {
      return (
        <Badge variant="secondary" className="bg-green-100 text-green-800">
          <CheckCircle className="h-3 w-3 mr-1" />
          Pagada
        </Badge>
      );
    }

    // Parcial (pagos parciales en una misma cuota)
    if (installment.is_partial || ((installment.paid_amount || 0) > 0.01 && (installment.remaining_amount || 0) > 0.01)) {
      return (
        <Badge variant="secondary" className="bg-orange-100 text-orange-800">
          <Clock className="h-3 w-3 mr-1" />
          Parcial
        </Badge>
      );
    }

    if (!installment.due_date) {
      return (
        <Badge variant="outline">
          <Clock className="h-3 w-3 mr-1" />
          Pendiente
        </Badge>
      );
    }

    try {
      // Parsear la fecha de vencimiento como fecha local (no UTC) para evitar problemas de zona horaria
      // Usar la fecha directamente sin conversión a Date para evitar problemas de zona horaria
      const [year, month, day] = installment.due_date.split('-').map(Number);
      const dueDate = new Date(year, month - 1, day); // month es 0-indexado, crear como fecha local
      const today = getCurrentDateInSantoDomingo();
      
      // Comparar solo las fechas (sin hora) para evitar problemas de zona horaria
      const dueDateOnly = new Date(dueDate.getFullYear(), dueDate.getMonth(), dueDate.getDate());
      const todayOnly = new Date(today.getFullYear(), today.getMonth(), today.getDate());
      const isOverdue = dueDateOnly < todayOnly;

      if (isOverdue) {
        return (
          <Badge variant="destructive">
            <AlertTriangle className="h-3 w-3 mr-1" />
            Vencida
          </Badge>
        );
      }
    } catch (error) {
      // Si hay error con la fecha, mostrar como pendiente
    }

    return (
      <Badge variant="outline">
        <Clock className="h-3 w-3 mr-1" />
        Pendiente
      </Badge>
    );
  };

  const getDaysOverdue = (dueDate: string) => {
    // Si el préstamo está saldado, no mostrar días de atraso
    if (loanInfo?.status === 'paid') {
      return 0;
    }
    if (!dueDate) return 0;
    try {
      // Parsear la fecha de vencimiento como fecha local (no UTC) para evitar problemas de zona horaria
      const [year, month, day] = dueDate.split('-').map(Number);
      const due = new Date(year, month - 1, day); // month es 0-indexado, crear como fecha local
      const today = getCurrentDateInSantoDomingo();
      
      // Comparar solo las fechas (sin hora) para evitar problemas de zona horaria
      const dueDateOnly = new Date(due.getFullYear(), due.getMonth(), due.getDate());
      const todayOnly = new Date(today.getFullYear(), today.getMonth(), today.getDate());
      
      // Calcular diferencia en días
      const diffTime = todayOnly.getTime() - dueDateOnly.getTime();
      const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));
      return Math.max(0, diffDays);
    } catch (error) {
      return 0;
    }
  };

  const formatDate = (dateString: string) => {
    if (!dateString) return '-';
    try {
      // Usar formatDateStringForSantoDomingo para evitar problemas de zona horaria
      return formatDateStringForSantoDomingo(dateString);
    } catch (error) {
      return '-';
    }
  };

  // CORRECCIÓN: Calcular totales usando valores originales sin redondear
  // Para evitar que la suma de valores redondeados cause diferencias (ej: 13,002 vs 13,000)
  let totalAmount = 0;
  let totalPaid = 0;
  let balancePending = 0; // Declarar fuera para usarlo después
  
  // Calcular total de abonos a capital
  const totalCapitalPayments = capitalPayments.reduce((sum, cp) => sum + (cp.amount || 0), 0);
  
  if (loanInfo) {
    const isIndefinite = String(loanInfo.amortization_type || '').toLowerCase() === 'indefinite';
    
    if (isIndefinite) {
      // Para préstamos indefinidos: Total = Capital Original + Interés total + Todos los cargos
      // `loanInfo.amount` es el monto PRESTADO (ya no baja con los abonos); el capital vigente es
      // lo prestado menos los abonos. `resolveIndefiniteCapital` también reconoce los préstamos a
      // los que la versión anterior ya les rebajó el monto.
      const { lentAmount: originalCapital, currentCapital } = resolveIndefiniteCapital(
        loanInfo.amount, capitalPayments as CapitalPaymentLike[],
      );
      // Redondeo a CENTAVOS: antes cada monto se redondeaba a pesos enteros (`Math.round`), y el
      // total de esta tabla no cuadraba con el de la ficha ni con el del inicio.
      const r2 = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100;
      
      // Calcular todos los cargos (cuotas con interest_amount = 0 y principal_amount = total_amount)
      // IMPORTANTE: Redondear cada valor individual ANTES de sumar para evitar diferencias de redondeo
      const chargesTotal = installments.reduce((sum, inst) => {
        const isCharge = Math.abs((inst as any).interest_amount || 0) < 0.01 && 
                        Math.abs((inst as any).principal_amount - ((inst as any).total_amount || inst.amount || 0)) < 0.01 &&
                        (inst as any).principal_amount > 0;
        if (isCharge) {
          const chargeAmount = (inst as any).total_amount !== undefined && (inst as any).total_amount !== null
            ? (inst as any).total_amount
            : (inst.amount || 0);
          return sum + (Math.round(Number(chargeAmount) * 100) / 100);
        }
        return sum;
      }, 0);
      
      // Calcular el interés total (pagado y pendiente)
      const interestTotal = installments.reduce((sum, inst) => {
        const isCharge = Math.abs((inst as any).interest_amount || 0) < 0.01 && 
                        Math.abs((inst as any).principal_amount - ((inst as any).total_amount || inst.amount || 0)) < 0.01 &&
                        (inst as any).principal_amount > 0;
        if (!isCharge) {
          const interestAmount = (inst as any).interest_amount !== undefined && (inst as any).interest_amount !== null
            ? (inst as any).interest_amount
            : (inst.interest_amount || 0);
          return sum + r2(interestAmount);
        }
        return sum;
      }, 0);
      
      // Total a pagar = Capital Original + Intereses (pagados y pendientes) + Cargos
      totalAmount = r2(originalCapital + interestTotal + chargesTotal);
      
      // Total pagado: usar los pagos reales + abonos a capital
      totalPaid = Math.round((totalPaidFromPayments + totalCapitalPayments) * 100) / 100;
      
      // Balance pendiente = Capital actual + Interés pendiente + Cargos no pagados
      const unpaidChargesAmountIndefinite = installments
        .filter(inst => {
          const isCharge = Math.abs((inst as any).interest_amount || 0) < 0.01 &&
                          Math.abs((inst as any).principal_amount - ((inst as any).total_amount || inst.amount || 0)) < 0.01 &&
                          (inst as any).principal_amount > 0;
          return isCharge && !inst.is_paid;
        })
        .reduce((sum, inst) => {
          const total = r2((inst as any).total_amount || inst.amount || 0);
          const paid = r2((inst as any).paid_amount || 0);
          return r2(sum + Math.max(0, total - paid));
        }, 0);
      
      const unpaidInterestTotal = installments
        .filter(inst => {
          const isCharge = Math.abs((inst as any).interest_amount || 0) < 0.01 && 
                          Math.abs((inst as any).principal_amount - ((inst as any).total_amount || inst.amount || 0)) < 0.01 &&
                          (inst as any).principal_amount > 0;
          return !isCharge && !inst.is_paid;
        })
        .reduce((sum, inst) => r2(sum + r2((inst as any).interest_amount || 0)), 0);

      // BALANCE PENDIENTE de un indefinido: el MISMO cálculo que la tarjeta y Detalles.
      //
      // FALLO REPORTADO (2026-10-01): esta tabla decía "Total Pendiente RD$35,000" mientras la
      // tarjeta decía "Balance Pendiente RD$35,525". Aquí el interés pendiente se sacaba de las
      // filas de `installments`, y un indefinido solo tiene UNA fila real: si estaba marcada como
      // pagada el interés pendiente era 0, aunque las filas de la tabla —generadas— enseñaran el
      // período en curso. `computeLoanBalanceBreakdown` cuenta los períodos generados.
      const desglose = computeLoanBalanceBreakdown(
        loanInfo as any,
        {
          payments: (allPayments || []) as any[],
          installments: installments as any[],
          capitalPayments: capitalPayments as CapitalPaymentLike[],
        },
      );
      balancePending = r2(desglose.totalBalance);

      console.log('[cuotas] indefinido balance:', {
        loanId,
        balancePending,
        porFilas: r2(currentCapital + unpaidInterestTotal + unpaidChargesAmountIndefinite),
        capitalPending: desglose.capitalPending,
        interestPending: desglose.interestPending,
        cargosPendientes: desglose.pendingCharges,
      });
    } else {
      // Para préstamos con plazo definido: calcular el total correctamente
      // IMPORTANTE: Usar total_amount del préstamo como base (sin redondear) y sumar solo los cargos
      // Esto evita problemas de redondeo acumulativo al sumar cuotas individuales
      // IMPORTANTE: El capital base debe reducirse por los abonos a capital
      const capitalAfterAbonos = Math.max(0, loanInfo.amount - totalCapitalPayments);
      const baseLoanTotal = (loanInfo as any).total_amount;
      
      if (baseLoanTotal && baseLoanTotal > 0) {
        // CORRECCIÓN: El total a pagar debe ser la suma de TODAS las cuotas (pagadas y pendientes) + todos los cargos
        // IMPORTANTE: Redondear cada valor individual ANTES de sumar para evitar diferencias de redondeo
        const allChargesTotal = installments.reduce((sum, inst) => {
          const isCharge = (inst as any).interest_amount === 0 && 
                          (inst as any).principal_amount > 0 && 
                          Math.abs((inst as any).principal_amount - ((inst as any).total_amount || inst.amount || 0)) < 0.01;
          if (isCharge) {
            const chargeAmount = (inst as any).total_amount !== undefined && (inst as any).total_amount !== null
              ? (inst as any).total_amount
              : (inst.amount || 0);
            // Redondear cada valor individual antes de sumar
            return sum + (Math.round(Number(chargeAmount) * 100) / 100);
          }
          return sum;
        }, 0);
        
        // Calcular suma de TODAS las cuotas (pagadas + pendientes, regulares, no cargos)
        const allRegularInstallmentsTotal = installments.reduce((sum, inst) => {
          const isCharge = (inst as any).interest_amount === 0 && 
                          (inst as any).principal_amount > 0 && 
                          Math.abs((inst as any).principal_amount - ((inst as any).total_amount || inst.amount || 0)) < 0.01;
          if (!isCharge) {
            const amount = (inst as any).total_amount !== undefined && (inst as any).total_amount !== null
              ? (inst as any).total_amount
              : (inst.amount || 0);
            // Redondear cada valor individual a centavos antes de sumar
            return sum + Math.round(Number(amount) * 100) / 100;
          }
          return sum;
        }, 0);
        
        // Total a pagar = Suma de TODAS las cuotas regulares (pagadas + pendientes) + Todos los cargos
        totalAmount = allRegularInstallmentsTotal + allChargesTotal;
        
        console.log('🔍 InstallmentsTable - Cálculo detallado de totalAmount:', {
          loanId,
          baseLoanTotal,
          allRegularInstallmentsTotal,
          allChargesTotal,
          totalAmount,
          installmentsCount: installments.length
        });
      } else {
        // Si no hay total_amount del préstamo, calcular usando la fórmula con capital ORIGINAL
        // El interés se calcula sobre el capital original, NO sobre el capital después de abonos
        const totalInterest = (loanInfo.amount * loanInfo.interest_rate * (loanInfo.term_months || installments.length)) / 100;
        // El total base usa el capital después de abonos pero el interés original
        const calculatedBaseTotal = capitalAfterAbonos + totalInterest;
        
        // Sumar solo los cargos (excluyendo penalidades)
        // IMPORTANTE: Redondear cada valor individual ANTES de sumar para evitar diferencias de redondeo
        const chargesTotal = installments.reduce((sum, inst) => {
          const isCharge = (inst as any).interest_amount === 0 && 
                          (inst as any).principal_amount > 0 && 
                          Math.abs((inst as any).principal_amount - ((inst as any).total_amount || inst.amount || 0)) < 0.01;
          if (isCharge) {
            const chargeAmount = (inst as any).total_amount !== undefined && (inst as any).total_amount !== null
              ? (inst as any).total_amount
              : (inst.amount || 0);
            // Redondear cada valor individual antes de sumar
            return sum + (Math.round(Number(chargeAmount) * 100) / 100);
          }
          return sum;
        }, 0);
        
        totalAmount = Math.round(calculatedBaseTotal) + chargesTotal;
      }
      
      // Total pagado: sumar montos de todas las cuotas pagadas (regulares + cargos pagados)
      // IMPORTANTE: Redondear cada valor individual ANTES de sumar para evitar diferencias de redondeo
      const paidRegularInstallmentsTotal = installments
        .filter(inst => {
          const isCharge = (inst as any).interest_amount === 0 && 
                          (inst as any).principal_amount > 0 && 
                          Math.abs((inst as any).principal_amount - ((inst as any).total_amount || inst.amount || 0)) < 0.01;
          return inst.is_paid && !isCharge;
        })
        .reduce((sum, inst) => {
          const amount = (inst as any).total_amount !== undefined && (inst as any).total_amount !== null
            ? (inst as any).total_amount
            : (inst.amount || 0);
          // Redondear cada valor individual antes de sumar
          return sum + Math.round(Number(amount) * 100) / 100;
        }, 0);
      
      const paidChargesTotal = installments
        .filter(inst => {
          const isCharge = (inst as any).interest_amount === 0 && 
                          (inst as any).principal_amount > 0 && 
                          Math.abs((inst as any).principal_amount - ((inst as any).total_amount || inst.amount || 0)) < 0.01;
          return isCharge && inst.is_paid;
        })
        .reduce((sum, inst) => {
          const chargeAmount = (inst as any).total_amount !== undefined && (inst as any).total_amount !== null
            ? (inst as any).total_amount
            : (inst.amount || 0);
          // Redondear cada valor individual antes de sumar
          return sum + (Math.round(Number(chargeAmount) * 100) / 100);
        }, 0);
      
      // CORRECCIÓN: Si tenemos totalPaidFromPayments (calculado desde pagos reales), usarlo
      // IMPORTANTE: Incluir abonos a capital en el total pagado
      if (totalPaidFromPayments > 0 || totalCapitalPayments > 0) {
        totalPaid = Math.round((totalPaidFromPayments + totalCapitalPayments) * 100) / 100;
      } else {
        // Fallback: Total pagado = suma de todas las cuotas pagadas (regulares + cargos pagados) + abonos a capital
        totalPaid = Math.round((paidRegularInstallmentsTotal + paidChargesTotal + totalCapitalPayments) * 100) / 100;
      }
      
      console.log('🔍 InstallmentsTable - Cálculo detallado de totalPaid:', {
        loanId,
        paidRegularInstallmentsTotal,
        paidChargesTotal,
        totalPaid,
        totalPaidFromPayments
      });
      
      // CORRECCIÓN: Calcular el balance pendiente como suma de cuotas pendientes + cargos no pagados
      // Las cuotas pendientes incluyen tanto capital como interés
      // IMPORTANTE: Redondear cada valor individual ANTES de sumar para evitar diferencias de redondeo
      // CORRECCIÓN CRÍTICA: Considerar pagos parciales - calcular cuánto se ha pagado de cada cargo
      const allCharges = installments.filter(inst => {
        const isCharge = (inst as any).interest_amount === 0 && 
                        (inst as any).principal_amount > 0 && 
                        Math.abs((inst as any).principal_amount - ((inst as any).total_amount || inst.amount || 0)) < 0.01;
        return isCharge;
      });
      
      const unpaidChargesAmount = allCharges.reduce((sum, inst) => {
        const chargeAmount = (inst as any).total_amount !== undefined && (inst as any).total_amount !== null
          ? (inst as any).total_amount
          : (inst.amount || 0);
        
        const chargeDueDate = inst.due_date?.split('T')[0];
        if (!chargeDueDate) {
          // Si no tiene fecha, usar el monto completo si no está pagado
          return sum + (inst.is_paid ? 0 : (Math.round(Number(chargeAmount) * 100) / 100));
        }
        
        // Obtener cargos con la misma fecha para distribuir pagos correctamente
        const chargesWithSameDate = allCharges.filter(c => c.due_date?.split('T')[0] === chargeDueDate)
          .sort((a, b) => (a.installment_number || 0) - (b.installment_number || 0));
        
        // Obtener pagos asignados a cargos con esta fecha
        const paymentsForCharges = (allPayments || []).filter(p => {
          const paymentDueDate = p.due_date?.split('T')[0];
          // Solo los pagos que SON de cargo: uno sin desglose es de cuota, aunque venza el mismo día.
          return paymentDueDate === chargeDueDate && isChargePayment(p);
        });
        
        const totalPaidForDate = paymentsForCharges.reduce((s, p) => s + (p.principal_amount || p.amount || 0), 0);
        const chargeIndex = chargesWithSameDate.findIndex(c => c.id === inst.id);
        
        let principalPaidForThisCharge = 0;
        if (chargeIndex >= 0 && chargesWithSameDate.length > 0) {
          let remainingPayments = totalPaidForDate;
          for (let i = 0; i < chargeIndex; i++) {
            const prevCharge = chargesWithSameDate[i];
            remainingPayments -= Math.min(remainingPayments, prevCharge.total_amount || prevCharge.amount || 0);
          }
          principalPaidForThisCharge = Math.min(remainingPayments, chargeAmount);
        } else {
          principalPaidForThisCharge = Math.min(totalPaidForDate, chargeAmount);
        }
        
        const remainingChargeAmount = Math.max(0, chargeAmount - principalPaidForThisCharge);
        // Redondear cada valor individual antes de sumar
        return sum + Math.round(remainingChargeAmount * 100) / 100;
      }, 0);
      
      // CORRECCIÓN: Calcular capital pendiente e interés pendiente por separado
      // Capital pendiente de cuotas regulares (sin cargos)
      const unpaidCapitalFromRegular = installments
        .filter(inst => {
          const isCharge = (inst as any).interest_amount === 0 && 
                          (inst as any).principal_amount > 0 && 
                          Math.abs((inst as any).principal_amount - ((inst as any).total_amount || inst.amount || 0)) < 0.01;
          return !inst.is_paid && !isCharge;
        })
        .reduce((sum, inst) => {
          const round2 = (v: number) => Math.round((Number(v || 0) * 100)) / 100;
          const principal = round2((inst as any).principal_amount || 0);
          const interest = round2((inst as any).interest_amount || 0);

          // Calcular pagos por due_date usando el MONTO (no el split guardado),
          // y distribuir: interés primero, luego capital.
          const instDueDate = inst.due_date?.split('T')[0];
          let totalPaid = 0;
          if (instDueDate) {
            const paymentsForThisInst = (allPayments || []).filter(p => {
              const paymentDueDate = p.due_date?.split('T')[0];
              return paymentDueDate === instDueDate;
            });
            totalPaid = round2(paymentsForThisInst.reduce((s, p) => s + (Number(p.amount || 0) || 0), 0));
          }

          const principalPaid = Math.min(principal, Math.max(0, round2(totalPaid - interest)));
          const remainingPrincipal = Math.max(0, round2(principal - principalPaid));
          return sum + (remainingPrincipal > 0.01 ? remainingPrincipal : 0);
        }, 0);
      
      // Interés pendiente de cuotas regulares
      const unpaidInterestFromRegular = installments
        .filter(inst => {
          const isCharge = (inst as any).interest_amount === 0 && 
                          (inst as any).principal_amount > 0 && 
                          Math.abs((inst as any).principal_amount - ((inst as any).total_amount || inst.amount || 0)) < 0.01;
          return !inst.is_paid && !isCharge;
        })
        .reduce((sum, inst) => {
          const round2 = (v: number) => Math.round((Number(v || 0) * 100)) / 100;
          const interest = round2((inst as any).interest_amount || 0);

          const instDueDate = inst.due_date?.split('T')[0];
          let totalPaid = 0;
          if (instDueDate) {
            const paymentsForThisInst = (allPayments || []).filter(p => {
              const paymentDueDate = p.due_date?.split('T')[0];
              return paymentDueDate === instDueDate;
            });
            totalPaid = round2(paymentsForThisInst.reduce((s, p) => s + (Number(p.amount || 0) || 0), 0));
          }

          const interestPaid = Math.min(interest, totalPaid);
          const remainingInterest = Math.max(0, round2(interest - interestPaid));
          return sum + (remainingInterest > 0.01 ? remainingInterest : 0);
        }, 0);
      
      // Balance pendiente = Capital pendiente (incluye cargos) + Interés pendiente
      // El capital pendiente de las cuotas regulares NO incluye los cargos, entonces se suman por separado
      balancePending = Math.round((unpaidCapitalFromRegular + unpaidInterestFromRegular + unpaidChargesAmount) * 100) / 100;
      
      // Lo pendiente es lo que suman las CUOTAS de esta misma tabla, sin mezclarlo con
      // `loans.remaining_balance`: esa columna la calcula la base con otra fórmula y, cuando no
      // coincidía, la tabla acababa diciendo un total que sus propias filas no sostenían.
      // El "Total a Pagar" se arma al final, ya con el pendiente y lo pagado.

      console.log('🔍 InstallmentsTable - Cálculo detallado de balance:', {
        loanId,
        unpaidCapitalFromRegular,
        unpaidInterestFromRegular,
        unpaidChargesAmount,
        balancePending,
        totalPaid,
        totalAmount,
        totalAmountRecalculated: totalPaid + balancePending
      });
    }
  } else {
    // Fallback: usar valores de la BD si no hay loanInfo
    // IMPORTANTE: Redondear cada valor individual ANTES de sumar para evitar diferencias de redondeo
    totalPaid = totalPaidFromPayments > 0 ? Math.round(totalPaidFromPayments * 100) / 100 : 
      installments.filter(inst => inst.is_paid).reduce((sum, inst) => {
        const amount = (inst as any).total_amount || inst.amount || 0;
        return sum + (Math.round(Number(amount) * 100) / 100);
      }, 0);
    
    // Calcular balance pendiente considerando pagos parciales
    const allCharges = installments.filter(inst => {
      const isCharge = Math.abs((inst as any).interest_amount || 0) < 0.01 && 
                      Math.abs((inst as any).principal_amount - ((inst as any).total_amount || inst.amount || 0)) < 0.01;
      return isCharge;
    });
    
    const unpaidChargesAmount = allCharges.reduce((sum, inst) => {
      const chargeAmount = (inst as any).total_amount || inst.amount || 0;
      const chargeDueDate = inst.due_date?.split('T')[0];
      
      if (!chargeDueDate) {
        return sum + (inst.is_paid ? 0 : (Math.round(Number(chargeAmount) * 100) / 100));
      }
      
      const chargesWithSameDate = allCharges.filter(c => c.due_date?.split('T')[0] === chargeDueDate)
        .sort((a, b) => (a.installment_number || 0) - (b.installment_number || 0));
      
      const paymentsForCharges = (allPayments || []).filter(p => {
        const paymentDueDate = p.due_date?.split('T')[0];
        const hasNoInterest = Math.abs(p.interest_amount || 0) < 0.01;
        return paymentDueDate === chargeDueDate && hasNoInterest;
      });
      
      const totalPaidForDate = paymentsForCharges.reduce((s, p) => s + (p.principal_amount || p.amount || 0), 0);
      const chargeIndex = chargesWithSameDate.findIndex(c => c.id === inst.id);
      
      let principalPaidForThisCharge = 0;
      if (chargeIndex >= 0 && chargesWithSameDate.length > 0) {
        let remainingPayments = totalPaidForDate;
        for (let i = 0; i < chargeIndex; i++) {
          const prevCharge = chargesWithSameDate[i];
          remainingPayments -= Math.min(remainingPayments, prevCharge.total_amount || prevCharge.amount || 0);
        }
        principalPaidForThisCharge = Math.min(remainingPayments, chargeAmount);
      } else {
        principalPaidForThisCharge = Math.min(totalPaidForDate, chargeAmount);
      }
      
      const remainingChargeAmount = Math.max(0, chargeAmount - principalPaidForThisCharge);
      return sum + (Math.round(remainingChargeAmount * 100) / 100);
    }, 0);
    
    const capitalPending = Math.round(((loanInfo?.amount || 0) - totalPaidFromPayments) * 100) / 100;
    const interestPending = installments
      .filter(inst => !inst.is_paid && !(Math.abs((inst as any).interest_amount || 0) < 0.01))
      .reduce((sum, inst) => sum + (Math.round(((inst as any).interest_amount || 0) * 100) / 100), 0);
    
    balancePending = capitalPending + interestPending + unpaidChargesAmount;
    totalAmount = totalPaid + balancePending;
  }
  
  // Si el préstamo está saldado, el total pendiente debe ser 0
  const isLoanSettled = loanInfo?.status === 'paid';

  // Las cuotas con los ABONOS A CAPITAL intercalados por fecha: el abono es un pago más y la
  // tabla tiene que decir cuándo se hizo y cuánto bajó el capital (pedido del 2026-09-11).
  const scheduleEntries = interleaveCapitalPayments(
    installments, inst => inst.due_date, capitalPayments as CapitalPaymentLike[],
  );
  /** "Capital: RD$150,000.00 → RD$100,000.00 · motivo" de un abono. */
  const abonoDetalle = (abono: CapitalPaymentEntry) => [
    abono.capitalBefore !== null && abono.capitalAfter !== null
      ? `Capital: RD$${formatCurrencyNumber(abono.capitalBefore)} → RD$${formatCurrencyNumber(abono.capitalAfter)}`
      : '',
    abono.reason || '',
  ].filter(Boolean).join(' · ');

  // ✅ CORRECCIÓN: El "Total Pendiente" debe salir del plan de cuotas real (installments),
  // no de `loan.total_amount` (puede quedar desactualizado tras un abono a capital).
  // `balancePending` ya se calcula como: capital pendiente (regular) + interés pendiente + cargos pendientes.
  const round2 = (v: number) => Math.round((Number(v || 0) * 100)) / 100;
  let totalPending = isLoanSettled ? 0 : Math.max(0, round2(balancePending));

  // FALLO REPORTADO (2026-09-11): "el total a pagar y el total pagado... según los montos ya está
  // saldado pero le faltan 2 por pagar". En un préstamo a plazo fijo con ABONO A CAPITAL, aquí se
  // hacía `total a pagar = loans.total_amount + cargos` y `pendiente = total − pagado`. Pero el
  // abono a capital REESCRIBE `total_amount` con las cuotas ya recalculadas (el capital abonado
  // sale de ahí) mientras que "Total Pagado" SÍ suma el abono: el abono se contaba dos veces, el
  // pendiente daba 0 y la tabla decía "100% pagado" con dos cuotas por cobrar.
  //
  // Ahora los tres números salen de lo mismo que enseñan las filas:
  //   Total Pendiente = lo que falta de las cuotas y cargos de esta tabla (`balancePending`)
  //   Total Pagado    = los pagos recibidos + los abonos a capital
  //   Total a Pagar   = Pagado + Pendiente
  // El abono a capital cuenta en las dos primeras cifras porque es un pago más: aparece como una
  // fila de la tabla y su importe ya no está en las cuotas que redujo.
  totalAmount = round2(totalPaid + totalPending);
  
  console.log('🔍 InstallmentsTable - Cálculo de totales finales:', {
    loanId,
    totalAmount,
    totalPaid,
    totalCapitalPayments,
    totalPending,
    isLoanSettled
  });
  const paidCount = installments.filter(inst => inst.is_paid).length;
  const pendingCount = installments.length - paidCount;

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="max-w-6xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Calendar className="h-5 w-5" />
              Tabla de Cuotas
              {loanInfo && (
                <span className="text-sm font-normal text-gray-600">
                  - {loanInfo.clients?.full_name}
                </span>
              )}
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={refreshData}
              disabled={loading}
              className="flex items-center gap-2"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
              Actualizar
            </Button>
          </DialogTitle>
        </DialogHeader>

        {loading ? (
          <div className="flex items-center justify-center py-8">
            <div className="text-center">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mx-auto mb-2"></div>
              <p className="text-gray-600">Cargando cuotas...</p>
            </div>
          </div>
        ) : installments.length === 0 ? (
          <div className="flex items-center justify-center py-8">
            <div className="text-center">
              <Calendar className="h-12 w-12 mx-auto mb-4 text-gray-400" />
              <p className="text-gray-600">No se encontraron cuotas para este préstamo</p>
            </div>
          </div>
        ) : (
          <div className="space-y-6">
            {/* Resumen del préstamo */}
            {loanInfo && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-lg">Información del Préstamo</CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
                    <div>
                      <span className="text-gray-600">Cliente:</span>
                      <div className="font-semibold">{loanInfo.clients?.full_name}</div>
                    </div>
                    <div>
                      <span className="text-gray-600">Monto Original:</span>
                      <div className="font-semibold">RD${formatCurrencyNumber(loanInfo.amount || 0)}</div>
                    </div>
                    <div>
                      <span className="text-gray-600">Balance Restante:</span>
                      <div className="font-semibold">RD${formatCurrencyNumber(totalPending)}</div>
                    </div>
                    <div>
                      <span className="text-gray-600">
                        {getInstallmentLabel(loanInfo.payment_frequency, true)}
                      </span>
                      <div className="font-semibold">RD${formatCurrencyNumber(loanInfo.monthly_payment || 0)}</div>
                    </div>
                  </div>
                </CardContent>
              </Card>
            )}

            {/* Estadísticas de cuotas */}
            <Card>
              <CardHeader>
                <CardTitle className="text-lg">Resumen de Cuotas</CardTitle>
                {installments.some(inst => !inst.amount || !inst.due_date) && (
                  <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-3 mt-2">
                    <div className="flex items-center gap-2 text-yellow-800">
                      <AlertTriangle className="h-4 w-4" />
                      <span className="text-sm">
                        ⚠️ Algunas cuotas tienen datos incompletos. Esto puede deberse a extensiones de plazo recientes.
                      </span>
                    </div>
                  </div>
                )}
              </CardHeader>
              <CardContent>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                  <div className="text-center p-3 bg-blue-50 rounded-lg">
                    <div className="text-2xl font-bold text-blue-600">
                      {String(loanInfo?.amortization_type || '').toLowerCase() === 'indefinite' ? '1/X' : installments.length}
                    </div>
                    <div className="text-sm text-gray-600">
                      Total {getInstallmentsLabel(loanInfo?.payment_frequency)}
                    </div>
                  </div>
                  <div className="text-center p-3 bg-green-50 rounded-lg">
                    <div className="text-2xl font-bold text-green-600">{paidCount}</div>
                    <div className="text-sm text-gray-600">Pagadas</div>
                  </div>
                  <div className="text-center p-3 bg-orange-50 rounded-lg">
                    <div className="text-2xl font-bold text-orange-600">{pendingCount}</div>
                    <div className="text-sm text-gray-600">Pendientes</div>
                  </div>
                  <div className="text-center p-3 bg-red-50 rounded-lg">
                    <div className="text-2xl font-bold text-red-600">
                      {installments.filter(inst => !inst.is_paid && getDaysOverdue(inst.due_date) > 0).length}
                    </div>
                    <div className="text-sm text-gray-600">Vencidas</div>
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* Tabla de cuotas */}
            <Card>
              <CardHeader>
                <CardTitle className="text-lg">Detalle de Cuotas</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="overflow-x-auto">
                  {/* Vista móvil */}
                  <div className="block md:hidden space-y-3">
                    {scheduleEntries.map((entry) => entry.kind === 'capital_payment' ? (
                      <div key={entry.entry.key} className="border border-teal-200 rounded-lg p-4 bg-teal-50">
                        <div className="flex justify-between items-center">
                          <span className="font-semibold text-teal-800 flex items-center gap-2">
                            <PiggyBank className="h-4 w-4" /> Abono a capital
                          </span>
                          <span className="font-bold text-teal-700">RD${formatCurrencyNumber(entry.entry.amount)}</span>
                        </div>
                        <div className="mt-2 text-sm text-teal-800">
                          {formatDate(entry.entry.dateIso)}
                          {abonoDetalle(entry.entry) && <div className="text-xs mt-1">{abonoDetalle(entry.entry)}</div>}
                        </div>
                      </div>
                    ) : ((installment: typeof entry.row) => (
                      <div key={installment.id} className="border rounded-lg p-4 bg-white">
                        <div className="flex justify-between items-start mb-3">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-lg">
                              {formatInstallmentLabel(
                                installment,
                                String(loanInfo?.amortization_type || '').toLowerCase() === 'indefinite',
                              )}
                            </span>
                            {getStatusBadge(installment)}
                          </div>
                          <div className="text-right">
                            <div className="font-bold text-green-600">
                              RD${formatCurrencyNumber(installment.amount || 0)}
                            </div>
                            {(installment.remaining_amount || 0) > 0.01 && (installment.paid_amount || 0) > 0.01 && (
                              <div className="text-xs mt-1 space-y-0.5">
                                <div className="text-gray-600">Abonado: RD${formatCurrencyNumber(installment.paid_amount || 0)}</div>
                                <div className="text-orange-600 font-semibold">Falta: RD${formatCurrencyNumber(installment.remaining_amount || 0)}</div>
                              </div>
                            )}
                          </div>
                        </div>
                        
                        <div className="grid grid-cols-2 gap-2 text-sm text-gray-600">
                          <div>
                            <span className="font-medium">Vence:</span>
                            <div>{formatDate(installment.due_date)}</div>
                          </div>
                          <div>
                            <span className="font-medium">Capital:</span>
                            <div>RD${formatCurrencyNumber(installment.principal_amount || 0)}</div>
                          </div>
                          <div>
                            <span className="font-medium">Interés:</span>
                            <div>RD${formatCurrencyNumber(installment.interest_amount || 0)}</div>
                          </div>
                          <div>
                            <span className="font-medium">Mora Pagada:</span>
                            <div>RD${formatCurrencyNumber(installment.late_fee_paid || 0)}</div>
                          </div>
                          {describeDueDiscount(rowDiscount(installment)) && (
                            <div className="col-span-2 text-emerald-700">
                              {describeDueDiscount(rowDiscount(installment))}
                            </div>
                          )}
                        </div>

                        {installment.is_paid && installment.paid_date && (
                          <div className="mt-2 pt-2 border-t text-sm text-green-600">
                            <span className="font-medium">Pagada el:</span> {formatDate(installment.paid_date)}
                          </div>
                        )}

                        {!isLoanSettled && !installment.is_paid && getDaysOverdue(installment.due_date) > 0 && (
                          <div className="mt-2 pt-2 border-t text-sm text-red-600">
                            <span className="font-medium">Días de atraso:</span> {getDaysOverdue(installment.due_date)}
                          </div>
                        )}
                      </div>
                    ))(entry.row))}
                  </div>

                  {/* Vista desktop */}
                  <div className="hidden md:block">
                    <table className="w-full border-collapse">
                      <thead>
                        <tr className="border-b bg-gray-50">
                          <th className="text-left p-3 font-semibold"># Cuota</th>
                          <th className="text-left p-3 font-semibold">Fecha Vencimiento</th>
                          <th className="text-left p-3 font-semibold">Monto</th>
                          <th className="text-left p-3 font-semibold">Capital</th>
                          <th className="text-left p-3 font-semibold">Interés</th>
                          <th className="text-left p-3 font-semibold">Mora Pagada</th>
                          <th className="text-left p-3 font-semibold">Estado</th>
                          <th className="text-left p-3 font-semibold">Fecha Pago</th>
                          <th className="text-left p-3 font-semibold">Días Atraso</th>
                        </tr>
                      </thead>
                      <tbody>
                        {scheduleEntries.map((entry) => entry.kind === 'capital_payment' ? (
                          <tr key={entry.entry.key} className="border-b bg-teal-50">
                            <td className="p-3 font-semibold text-teal-800">
                              <div className="flex items-center gap-2">
                                <PiggyBank className="h-4 w-4" /> Abono a capital
                              </div>
                            </td>
                            <td className="p-3 text-teal-800">{formatDate(entry.entry.dateIso)}</td>
                            <td className="p-3 font-semibold text-teal-700">RD${formatCurrencyNumber(entry.entry.amount)}</td>
                            <td className="p-3 text-teal-700">RD${formatCurrencyNumber(entry.entry.amount)}</td>
                            <td className="p-3 text-teal-800 text-sm" colSpan={5}>
                              <Badge variant="outline" className="mr-2 border-teal-300 bg-teal-100 text-teal-800">Abono</Badge>
                              {abonoDetalle(entry.entry)}
                            </td>
                          </tr>
                        ) : ((installment: typeof entry.row) => (
                          <tr key={installment.id} className="border-b hover:bg-gray-50">
                            <td className="p-3 font-semibold">
                              {formatInstallmentLabel(
                                installment,
                                String(loanInfo?.amortization_type || '').toLowerCase() === 'indefinite',
                              )}
                            </td>
                            <td className="p-3">{formatDate(installment.due_date)}</td>
                            <td className="p-3 font-semibold text-green-600">
                              <div>RD${formatCurrencyNumber(installment.amount || 0)}</div>
                              {(installment.remaining_amount || 0) > 0.01 && (installment.paid_amount || 0) > 0.01 && (
                                <div className="text-xs mt-1">
                                  <div className="text-gray-600">Abonado: RD${formatCurrencyNumber(installment.paid_amount || 0)}</div>
                                  <div className="text-orange-600 font-semibold">Falta: RD${formatCurrencyNumber(installment.remaining_amount || 0)}</div>
                                </div>
                              )}
                              {/* La cuota se acreditó completa; parte se perdonó como descuento. */}
                              {describeDueDiscount(rowDiscount(installment)) && (
                                <div className="text-xs mt-1 font-normal text-emerald-700">
                                  {describeDueDiscount(rowDiscount(installment))}
                                </div>
                              )}
                            </td>
                            <td className="p-3">RD${formatCurrencyNumber(installment.principal_amount || 0)}</td>
                            <td className="p-3">RD${formatCurrencyNumber(installment.interest_amount || 0)}</td>
                            <td className="p-3">RD${formatCurrencyNumber(installment.late_fee_paid || 0)}</td>
                            <td className="p-3">{getStatusBadge(installment)}</td>
                            <td className="p-3">
                              {installment.paid_date ? formatDate(installment.paid_date) : '-'}
                            </td>
                            <td className="p-3">
                              {!isLoanSettled && !installment.is_paid && getDaysOverdue(installment.due_date) > 0 ? (
                                <span className="text-red-600 font-semibold">
                                  {getDaysOverdue(installment.due_date)} días
                                </span>
                              ) : (
                                '-'
                              )}
                            </td>
                          </tr>
                        ))(entry.row))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* Totales */}
            <Card>
              <CardContent className="pt-6">
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-center">
                  <div>
                    <div className="text-lg font-bold text-blue-600">
                      RD${formatCurrencyNumber(totalAmount)}
                    </div>
                    <div className="text-sm text-gray-600">Total a Pagar</div>
                  </div>
                  <div>
                    <div className="text-lg font-bold text-green-600">
                      RD${formatCurrencyNumber(totalPaid)}
                    </div>
                    <div className="text-sm text-gray-600">Total Pagado</div>
                  </div>
                  <div>
                    <div className="text-lg font-bold text-orange-600">
                      RD${formatCurrencyNumber(totalPending)}
                    </div>
                    <div className="text-sm text-gray-600">Total Pendiente</div>
                  </div>
                  <div>
                    <div className="text-lg font-bold text-gray-600">
                      {totalAmount > 0 ? Math.round((totalPaid / totalAmount) * 100) : 0}%
                    </div>
                    <div className="text-sm text-gray-600">% Pagado</div>
                  </div>
                </div>
              </CardContent>
            </Card>

            <div className="flex justify-end">
              <Button variant="outline" onClick={onClose}>
                <X className="h-4 w-4 mr-2" />
                Cerrar
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
};
