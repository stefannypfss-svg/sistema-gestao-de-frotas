import React from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { useStore } from './hooks/useStore';
import { useAuth } from './hooks/useAuth';
import { disconnectDisponibilidade } from './hooks/useDisponibilidadeLazy';
import { disconnectEventosManutencao } from './hooks/useEventosManutencaoLazy';
import { desconectarDisponibilidadeHoje } from './hooks/useDisponibilidadeHoje';
import { garantirMigracaoSinistroAvaria } from './services/manutencaoBackfill';
import { desconectarResumos } from './services/disponibilidadeResumo';
import { estaVendido } from './lib/equipamentosVendidos';
import { TabId } from './config/navigation';
import { Topbar } from './components/layout/Topbar';
import { WorksView } from './features/works/WorksView';
import { PlanningView } from './features/planning/PlanningView';
import { ForecastView } from './features/forecast/ForecastView';
import { TechnicalDataView } from './features/technicalData/TechnicalDataView';
import { EquipamentoObraView } from './features/equipamentoObra/EquipamentoObraView';
import { DashboardView } from './features/dashboard/DashboardView';
import { TabelaLocacaoView } from './features/tabelaLocacao/TabelaLocacaoView';
import { DisponibilidadeView } from './features/disponibilidade/DisponibilidadeView';
import { AnaliseDisponibilidadeView } from './features/analiseDisponibilidade/AnaliseDisponibilidadeView';
import { ManutencaoView } from './features/manutencao/ManutencaoView';
import { ControleAvariasView } from './features/controleAvarias/ControleAvariasView';
import { MaoDeObraView } from './features/maoDeObra/MaoDeObraView';
import { LoginView } from './features/auth/LoginView';

function AppShell() {
  const [activeTab, setActiveTab] = React.useState<TabId>('dashboard');
  const { equipments, works, allocations, equipamentoObra, tabelaLocacao, avarias, maoDeObra, isLoading } = useStore();
  const { logout } = useAuth();

  // Equipamentos com Status Geral "Vendido" saem das telas operacionais
  // (todas as telas, menos o Inventário e a Previsão, que precisa do histórico de receita). Os dados
  // continuam no banco: o Inventário mostra todos e abre o histórico deles.
  const vendidos = React.useMemo(
    () => new Set(equipments.items.filter(estaVendido).map((e) => e.prefixo)),
    [equipments.items],
  );
  const equipmentsOperacionais = React.useMemo(
    () => ({ ...equipments, items: equipments.items.filter((e) => !vendidos.has(e.prefixo)) }),
    [equipments, vendidos],
  );
  const avariasOperacionais = React.useMemo(
    () => ({ ...avarias, items: avarias.items.filter((a) => !vendidos.has(a.prefixo)) }),
    [avarias, vendidos],
  );
  const allocationsOperacionais = React.useMemo(
    () => ({ ...allocations, items: allocations.items.filter((a) => !vendidos.has(a.prefixo)) }),
    [allocations, vendidos],
  );
  const equipamentoObraOperacional = React.useMemo(
    () => ({ ...equipamentoObra, items: equipamentoObra.items.filter((r) => !vendidos.has(r.prefixo)) }),
    [equipamentoObra, vendidos],
  );

  // `disponibilidade` é assinada sob demanda (ver useDisponibilidadeLazy) e
  // vive fora do ciclo de vida de qualquer tela — encerra só quando o
  // AppShell inteiro desmonta, ou seja, no logout.
  React.useEffect(() => () => {
    disconnectDisponibilidade();
    disconnectEventosManutencao();
    desconectarDisponibilidadeHoje();
    desconectarResumos();
  }, []);

  // Migração pontual (tipo legado 'Sinistro' → 'Avaria'): roda sozinha uma
  // vez pra sempre, controlada por uma flag no Firestore — ninguém precisa
  // clicar em botão nenhum pra isso acontecer (ver garantirMigracaoSinistroAvaria).
  React.useEffect(() => {
    garantirMigracaoSinistroAvaria().catch((e) =>
      console.error('[App] falha na migração automática Sinistro → Avaria:', e),
    );
  }, []);

  if (isLoading) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-white">
        <div className="flex flex-col items-center gap-4">
          <div className="w-12 h-12 border-4 border-brand border-t-transparent rounded-full animate-spin" />
          <p className="text-sm font-bold text-brand animate-pulse">
            Carregando Cortez Rental...
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#f0f2f5] text-slate-900 font-sans selection:bg-brand selection:text-white pt-[52px]">
      <Topbar activeTab={activeTab} setActiveTab={setActiveTab} onLogout={logout} />

      <main className="w-full relative overflow-x-hidden px-4 md:px-8 py-8">
        <AnimatePresence mode="wait">
          <motion.div
            key={activeTab}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            transition={{ duration: 0.2 }}
            className="w-full"
          >
            {activeTab === 'dashboard' && (
              <DashboardView
                registros={equipamentoObraOperacional}
                equipments={equipmentsOperacionais}
              />
            )}
            {activeTab === 'dados-tecnicos' && (
              <TechnicalDataView equipments={equipments} />
            )}
            {activeTab === 'equip-por-obra' && (
              <EquipamentoObraView
                registros={equipamentoObraOperacional}
                equipments={equipmentsOperacionais}
                works={works.items}
              />
            )}
            {activeTab === 'disponibilidade' && (
              <DisponibilidadeView
                equipments={equipmentsOperacionais}
                equipamentoObra={equipamentoObraOperacional}
              />
            )}
            {activeTab === 'analise-disponibilidade' && (
              <AnaliseDisponibilidadeView
                equipments={equipmentsOperacionais}
                equipamentoObra={equipamentoObraOperacional}
              />
            )}
            {activeTab === 'manutencao' && (
              <ManutencaoView equipments={equipmentsOperacionais} equipamentoObra={equipamentoObraOperacional} />
            )}
            {activeTab === 'controle-avarias' && (
              <ControleAvariasView
                equipments={equipmentsOperacionais}
                works={works}
                avarias={avariasOperacionais}
              />
            )}
            {activeTab === 'obras' && <WorksView works={works} />}
            {activeTab === 'planejamento' && (
              <PlanningView
                equipments={equipmentsOperacionais.items}
                works={works.items}
                allocations={allocationsOperacionais}
              />
            )}
            {activeTab === 'previsao' && (
              <ForecastView
                equipments={equipments.items}
                equipamentoObra={equipamentoObra.items}
                tabelaLocacao={tabelaLocacao.items}
                works={works.items}
              />
            )}
            {activeTab === 'tabela-locacao' && (
              <TabelaLocacaoView
                equipments={equipmentsOperacionais}
                works={works}
                tabelaLocacao={tabelaLocacao}
                equipamentoObra={equipamentoObraOperacional}
              />
            )}
            {activeTab === 'mao-de-obra' && (
              <MaoDeObraView maoDeObra={maoDeObra} equipamentoObra={equipamentoObraOperacional} />
            )}
          </motion.div>
        </AnimatePresence>
      </main>
    </div>
  );
}

export default function App() {
  const { user, loading } = useAuth();

  if (loading) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-white">
        <div className="w-12 h-12 border-4 border-brand border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (!user) {
    return <LoginView />;
  }

  return <AppShell />;
}
