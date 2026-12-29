import { inject } from '@angular/core';
import { KUBE_CLUSTER_NAME, KUBE_OPERATIONS, QuiverError, kubeQueryErrors, writeLinkValues, type KubeOperation, type TeleportStatus } from '@quiver/core';
import { AppState, DeepLinks, HostBridge, LinkValuesSchema, defineModuleUI, linkTarget, linkText } from '@quiver/ui';
import { ShieldCheck } from 'lucide';
import { z } from 'zod';
import { toQuery, valuesOfLink, valuesToLink, type KubeValues } from './kube-query-model';
import { TeleportActions } from './teleport-actions';
import { TeleportRenewalStatusItem } from './teleport-renewal-status-item';

/**
 * App-wide Teleport access: one section per cluster (a tsh profile), pinned resources on top,
 * databases behind `tsh proxy db` tunnels and Kubernetes clusters with a query view (read-only
 * queries, typed actions behind a confirmation, port forwards). Nothing here is stored in
 * `.quiver/`; clusters, pins and protected clusters live in global config, the Kubernetes history
 * in the app data folder.
 */
export const teleportModuleUI = defineModuleUI({
  id: 'teleport',
  title: 'Teleport',
  icon: ShieldCheck,
  order: 25,
  availability: 'always',
  sidebar: () => import('./teleport-sidebar').then((m) => m.TeleportSidebar),
  tabs: { 'teleport.kube': () => import('./kube-query-tab').then((m) => m.KubeQueryTab) },
  // Keep me logged in: reports whether the window is in front and announces renewals, also while Teleport is hidden.
  statusItems: [TeleportRenewalStatusItem],
  statusItemsWhenHidden: true,
  actions: () => {
    const teleport = inject(TeleportActions);
    const app = inject(AppState);
    return [
      { id: 'teleport.login.ui', title: 'Teleport: log in', group: 'Teleport', keywords: ['tsh', 'sso'], run: () => teleport.loginFromPalette() },
      { id: 'teleport.logout.ui', title: 'Teleport: log out of all clusters', group: 'Teleport', keywords: ['tsh'], run: () => teleport.logoutFromPalette() },
      { id: 'teleport.show', title: 'Teleport: clusters, databases and pins', group: 'Teleport', run: () => app.setActiveModule('teleport') },
    ];
  },
  links: () => {
    const host = inject(HostBridge);
    const links = inject(DeepLinks);
    const operations = KUBE_OPERATIONS.map((o) => o.id) as [KubeOperation, ...KubeOperation[]];
    return {
      // A read of a Kubernetes cluster, filled in; tsh is not started until the user loads the tab, and Run runs it.
      'teleport.kube': linkTarget({
        item: false,
        global: true,
        connects: true,
        params: z.object({
          proxy: z.string().min(1),
          cluster: z.string().max(253).regex(KUBE_CLUSTER_NAME, 'it is not the name of a cluster'),
          operation: z.enum(operations, 'a link only carries operations that read').optional(),
          values: LinkValuesSchema.optional(),
        }),
        find: async (_id, _workspaceId, { proxy, operation, values }) => {
          // Loading the tab talks to the proxy, so it has to be one the user added, not one the link brings.
          const { clusters } = await host.invoke<TeleportStatus>('teleport.status', {}, null);
          if (!clusters.some((c) => c.proxy === proxy)) throw new QuiverError('NOT_FOUND', `It is for a Teleport cluster Quiver does not know: ${proxy}. Add it in the Teleport sidebar, then open the link again.`);
          const given = valuesOfLink(operation ?? 'list', values ?? {});
          const errors = kubeQueryErrors(toQuery(operation ?? 'list', given));
          const wrong = Object.keys(given).find((key) => errors[key]);
          if (wrong) throw new QuiverError('INVALID_INPUT', `The ${wrong} it gives is not right: ${errors[wrong]}`);
          return { id: '' };
        },
        open: (_item, { proxy, cluster, operation, values }) => {
          const filled = values ? { values: valuesOfLink(operation ?? 'list', values) } : {};
          links.openTab({ type: 'teleport.kube', title: cluster, held: true, data: { id: `${proxy}|${cluster}`, proxy, cluster, operation, ...filled } });
        },
        ofTab: (data) => {
          const operation = linkText(data['operation']);
          const values = data['values'] as KubeValues | undefined;
          return {
            params: {
              proxy: linkText(data['proxy']),
              cluster: linkText(data['cluster']),
              operation: operation === 'list' ? undefined : operation,
              values: values && writeLinkValues(valuesToLink((operation ?? 'list') as KubeOperation, values)),
            },
          };
        },
      }),
    };
  },
});
