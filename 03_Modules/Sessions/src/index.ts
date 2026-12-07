// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0
import type { IDtoEvent, OcpiConfig } from '@citrineos/ocpi-base';

import {
  AbstractDtoModule,
  AsDtoEventHandler,
  CdrBroadcaster,
  DtoEventObjectType,
  DtoEventType,
  OcpiConfigToken,
  OcpiGraphqlClient,
  OcpiModule,
  RabbitMqDtoReceiver,
  SessionBroadcaster,
} from '@citrineos/ocpi-base';
import type { ILogObj } from 'tslog';
import { Logger } from 'tslog';
import { Inject, Service } from 'typedi';
import { SessionsModuleApi } from './module/SessionsModuleApi.js';
import type { MeterValueDto, TransactionDto } from '@zetra/citrineos-base';
import { logDbBroadcast } from '@citrineos/ocpi-base';
export { SessionsModuleApi } from './module/SessionsModuleApi.js';
export type { ISessionsModuleApi } from './module/ISessionsModuleApi.js';
import {
  getTransactionForBroadcast,
  getTokenOwnerPartnerId,
} from './sessionBroadcastHelpers.js';
import {
  catchUpSettingsFromConfig,
  TransactionEndCatchUp,
} from './TransactionEndCatchUp.js';
export {
  TransactionEndCatchUp,
  catchUpSettingsFromConfig,
} from './TransactionEndCatchUp.js';

@Service()
export class SessionsModule extends AbstractDtoModule implements OcpiModule {
  /** Undefined when disabled in config (events.catchUp.enabled = false). */
  readonly transactionEndCatchUp?: TransactionEndCatchUp;

  constructor(
    @Inject(OcpiConfigToken) config: OcpiConfig,
    logger: Logger<ILogObj>,
    readonly ocpiGraphqlClient: OcpiGraphqlClient,
    readonly sessionBroadcaster: SessionBroadcaster,
    readonly cdrBroadcaster: CdrBroadcaster,
  ) {
    super(config, new RabbitMqDtoReceiver(config, logger), logger);
    const catchUpConfig = config.events?.catchUp;
    if (catchUpConfig?.enabled ?? true) {
      this.transactionEndCatchUp = new TransactionEndCatchUp(
        ocpiGraphqlClient,
        this._logger,
        catchUpSettingsFromConfig(catchUpConfig),
        (id) => this.finishTransactionById(id),
      );
    }
  }

  /**
   * Event handlers and the transaction-end catch-up run together: only on the instance that
   * processes events (the leader).
   */
  async initHandlers(): Promise<void> {
    await super.initHandlers();
    this.transactionEndCatchUp?.start();
  }

  async stopHandlers(): Promise<void> {
    await this.transactionEndCatchUp?.stop();
    await super.stopHandlers();
  }

  getController(): any {
    return SessionsModuleApi;
  }

  async init(): Promise<void> {
    this._logger.info('Initializing Sessions Module...');
    await this._receiver.init();
    this._logger.info('Sessions Module initialized successfully.');
  }

  async shutdown(): Promise<void> {
    this._logger.info('Shutting down Sessions Module...');
    await this.transactionEndCatchUp?.stop();
    await super.shutdown();
  }

  @AsDtoEventHandler(
    DtoEventType.INSERT,
    DtoEventObjectType.Transaction,
    'TransactionNotification',
  )
  async handleTransactionInsert(
    event: IDtoEvent<TransactionDto>,
  ): Promise<void> {
    logDbBroadcast(
      this._logger,
      'debug',
      'Handling Transaction Insert:',
      event,
    );
    const transactionDto = event._payload;
    const transaction = await getTransactionForBroadcast(
      this.ocpiGraphqlClient,
      this._logger,
      transactionDto.id,
      'insert',
    );
    if (!transaction) return;
    const tenant = transactionDto.tenant;

    await this.sessionBroadcaster.broadcastPutSession(
      tenant!,
      transaction,
      getTokenOwnerPartnerId(transaction),
    );
  }

  @AsDtoEventHandler(
    DtoEventType.UPDATE,
    DtoEventObjectType.Transaction,
    'TransactionNotification',
  )
  async handleTransactionUpdate(
    event: IDtoEvent<Partial<TransactionDto>>,
  ): Promise<void> {
    logDbBroadcast(
      this._logger,
      'debug',
      'Handling Transaction Update:',
      event,
    );
    const transactionDto = event._payload;
    // const isEnd = transactionDto.isActive === false;
    const hasMeterProgress =
      transactionDto.totalKwh !== undefined ||
      transactionDto.meterStart !== undefined;

    const fullTx = await getTransactionForBroadcast(
      this.ocpiGraphqlClient,
      this._logger,
      transactionDto.id,
      'update',
    );
    if (!fullTx) return;
    const isEnd =
      transactionDto.isActive === false || fullTx.isActive === false;
    // chargingState drives the OCPI status (EVConnected -> PENDING, else ACTIVE),
    // so a state-only update must still be pushed: Gireve exempts status changes
    // from its meter-value throttle and treats ACTIVE as a key update.
    const hasChargingStateChange = transactionDto.chargingState !== undefined;
    if (!isEnd && !hasMeterProgress && !hasChargingStateChange) {
      this._logger.info(
        `Transaction is not end and has no meter progress or state change: ${event._eventId}`,
      );
      return;
    }
    if (!fullTx) {
      this._logger.error(
        `Full Transaction DTO not found for id ${transactionDto.id}, cannot broadcast.`,
      );
      return;
    }
    const fullTransaction = {
      ...fullTx,
      ...transactionDto,
    } as TransactionDto;

    const tenant = transactionDto.tenant;
    await this.sessionBroadcaster.broadcastPatchSession(
      tenant!,
      fullTransaction,
      getTokenOwnerPartnerId(fullTransaction),
    );
    if (transactionDto.isActive === false) {
      this._logger.info(`Transaction is no longer active: ${event._eventId}`);
      await this.finishTransaction(fullTransaction);
    }
  }

  /** End of a transaction, after its final session update: send the CDR, forget the dedupe. */
  private async finishTransaction(transaction: TransactionDto): Promise<void> {
    await this.cdrBroadcaster.broadcastPostCdr(transaction);
    this.sessionBroadcaster.clearSessionBroadcastDedupe(transaction);
  }

  /**
   * Catch-up of a transaction whose end event was lost: the same steps as the end branch of
   * handleTransactionUpdate, from the stored row.
   */
  async finishTransactionById(id: number): Promise<void> {
    const transaction = await getTransactionForBroadcast(
      this.ocpiGraphqlClient,
      this._logger,
      id,
      'catch-up',
    );
    if (!transaction) return;
    await this.sessionBroadcaster.broadcastPatchSession(
      transaction.tenant!,
      transaction,
      getTokenOwnerPartnerId(transaction),
    );
    await this.finishTransaction(transaction);
  }

  // @AsDtoEventHandler(
  //   DtoEventType.INSERT,
  //   DtoEventObjectType.MeterValue,
  //   'MeterValueNotification',
  // )
  // async handleMeterValueInsert(event: IDtoEvent<MeterValueDto>): Promise<void> {
  //   logDbBroadcast(
  //     this._logger,
  //     'debug',
  //     'Handling Meter Value Insert:',
  //     event,
  //   );
  //   const meterValueDto = event._payload;
  //   const tenant = meterValueDto.tenant;
  //   if (meterValueDto.transactionDatabaseId) {
  //     const fullTransactionDtoResponse = await this.ocpiGraphqlClient.request<
  //       GetTransactionByTransactionIdQueryResult,
  //       GetTransactionByTransactionIdQueryVariables
  //     >(GET_TRANSACTION_BY_TRANSACTION_ID_QUERY, {
  //       transactionId: meterValueDto.transactionId!,
  //     });
  //     this._logger.debug(
  //       `Meter Value belongs to Transaction: ${meterValueDto.transactionDatabaseId}`,
  //     );
  //     if (!meterValueDto.tariffId) {
  //       this._logger.error(
  //         `Tariff ID missing in Meter Value notification for Transaction ${meterValueDto.transactionDatabaseId}, cannot broadcast.`,
  //       );
  //       return;
  //     }

  //     if (!fullTransactionDtoResponse.Transactions[0]) {
  //       this._logger.error(
  //         `Transaction not found for meter value ${meterValueDto.transactionDatabaseId}, cannot broadcast.`,
  //       );
  //       return;
  //     }

  //     await this.sessionBroadcaster.broadcastPatchSessionChargingPeriod(
  //       tenant!,
  //       meterValueDto,
  //       fullTransactionDtoResponse.Transactions[0].authorization?.tenantPartner
  //         ?.id,
  //     );
  //   }
  // }
}
