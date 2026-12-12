import {Database} from '../database';
import config from '../../config/config';
import objectHash from '../../core/crypto/object-hash';
import _ from 'lodash';

export default class Advertiser {
    constructor(database) {
        this.database                   = database;
        this.normalizationRepository    = null;
        this.advertismentAttributeCache = {};
        this.advertisementGUIDCache     = new Set();
    }

    setNormalizationRepository(repository) {
        this.normalizationRepository = repository;
    }

    getAdvertisementIfPaymentNotFound(advertisementGUID, requestGUID) {
        return new Promise((resolve, reject) => {
            this.database.get(`SELECT *
                               FROM advertisement_advertiser.advertisement
                               WHERE NOT EXISTS(
                                   SELECT advertisement_request_guid
                                   FROM advertisement_advertiser.advertisement_ledger
                                   WHERE advertisement_guid = ?1
                                     AND advertisement_request_guid = ?2)
                                 AND EXISTS(
                                   SELECT advertisement_request_guid
                                   FROM advertisement_advertiser.advertisement_request_log
                                   WHERE advertisement_guid = ?1
                                     AND advertisement_request_guid = ?2)
                                 AND advertisement_guid = ?1
                                 AND status = 1`,
                [
                    advertisementGUID,
                    requestGUID
                ],
                (err, data) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(data);
                });
        });
    }

    getAdvertisementByProtocolAddressFunding(protocolAddressFunding) {
        return this.getAdvertisementList({protocol_address_funding: protocolAddressFunding});
    }

    listAdvertisementType(where) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery('SELECT * FROM advertisement_advertiser.advertisement_type', where);
            this.database.all(sql, parameters, (err, data) => {
                if (err) {
                    return reject(err);
                }
                if (data.length === 0) {
                    return resolve(data);
                }
                const types = {};
                data.forEach(type => {
                    types[type.advertisement_type_guid] = {
                        ...type
                    };
                });

                resolve(_.values(types));
            });
        });
    }

    toggleAdvertisementStatus(advertisement_guid) {
        let where = {advertisement_guid: advertisement_guid};
        let set   = [];

        return this.getAdvertisement({advertisement_guid: advertisement_guid}).then(advertisement => {

            set['status'] = advertisement.status == 1 ? 0 : 1;
            return new Promise((resolve, reject) => {
                const {
                          sql,
                          parameters
                      } = Database.buildUpdate(`UPDATE advertisement_advertiser.advertisement`, set, where);
                this.database.run(sql, parameters, (err, data) => {
                    if (err) {
                        return reject(err);
                    }

                    // the cache holds every advertisement owned by this node, whatever its status
                    this.advertisementGUIDCache.add(advertisement.advertisement_guid);
                    resolve();
                });
            });

        });
    }

    listCategory(where) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery('SELECT * FROM advertisement_advertiser.advertisement_category', where);
            this.database.all(sql, parameters, (err, data) => {
                if (err) {
                    return reject(err);
                }

                if (data.length === 0) {
                    return resolve(data);
                }

                const categories = {};
                data.forEach(category => {
                    categories[category.advertisement_category_guid] = {
                        ...category
                    };
                });

                resolve(_.values(categories));
            });
        });
    }

    getCategory(where) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery('SELECT * FROM advertisement_category', where);
            this.database.get(sql, parameters, (err, data) => {
                if (err) {
                    return reject(err);
                }

                resolve(data);
            });
        });
    }

    getCategoryByGuid(categoryGuid) {
        return this.getCategory({advertisement_category_guid: categoryGuid});
    }

    syncAdvertisementToConsumer(consumerGUID, deviceGUID, ipAddress) {
        return new Promise((resolve, reject) => {
            this.database.all(`SELECT *
                               FROM advertisement_advertiser.advertisement
                               WHERE advertisement_guid NOT IN
                                     (SELECT advertisement_guid
                                      FROM advertisement_advertiser.advertisement_request_log
                                      WHERE tangled_guid_consumer = ?
                                        AND status = 1)
                                 AND advertisement_guid NOT IN
                                     (SELECT advertisement_guid
                                      FROM advertisement_advertiser.advertisement_request_log
                                      WHERE tangled_guid_device = ?
                                        AND status = 1)
                                 AND advertisement_guid NOT IN
                                     (SELECT advertisement_guid
                                      FROM advertisement_advertiser.advertisement_request_log
                                      WHERE ip_address_consumer = ?
                                        AND status = 1
                                      GROUP BY advertisement_guid
                                      HAVING count(1) >= ?)
                                 AND status = 1`, [
                consumerGUID,
                deviceGUID,
                ipAddress,
                config.ADS_TRANSACTION_IP_MAX
            ], (err, data) => {
                if (err) {
                    return reject(err);
                }

                this._buildConsumerAdvertisementList(data).then(advertisementList => resolve(advertisementList)).catch(e => reject(e));
            });
        });
    }

    listConsumerActiveAdvertisement(consumerGUID) {
        return new Promise((resolve, reject) => {
            this.database.all(`SELECT a.*, r.advertisement_request_guid
                               FROM advertisement_advertiser.advertisement_request_log r
                                        INNER JOIN advertisement_advertiser.advertisement a
                                                   USING (advertisement_guid)
                               WHERE r.tangled_guid_consumer = ?
                                 AND r.status = 1
                                 AND a.status = 1
                                 AND NOT EXISTS(SELECT 1 -- paid ads are not synced, so a consumer never re-adds an ad it already pruned
                                                FROM advertisement_advertiser.advertisement_ledger l
                                                WHERE l.advertisement_guid = r.advertisement_guid
                                                  AND l.advertisement_request_guid = r.advertisement_request_guid
                                                  AND l.tx_address_deposit_vout_md5 IS NOT NULL)`, [consumerGUID], (err, data) => {
                if (err) {
                    return reject(err);
                }

                this._buildConsumerAdvertisementList(data).then(advertisementList => resolve(advertisementList)).catch(e => reject(e));
            });
        });
    }

    countAdvertisement() {
        return new Promise((resolve, reject) => {
            this.database.get(`SELECT count(*) as advertisement_count
                               FROM advertisement_advertiser.advertisement`, [], (err, data) => {
                if (err) {
                    return reject(err);
                }
                resolve(data.advertisement_count);
            });
        });
    }

    logAdvertisementRequest(guid, deviceGUID, consumerGUID, ipAddress, requestGUID, protocolAddressKeyIdentifier, rawRequest) {
        return new Promise((resolve, reject) => {
            this.database.run(`INSERT INTO advertisement_advertiser.advertisement_request_log
                               (log_guid,
                                advertisement_guid,
                                advertisement_request_guid,
                                tangled_guid_consumer,
                                tangled_guid_device,
                                ip_address_consumer,
                                protocol_address_key_identifier,
                                advertisement_request_raw)
                               VALUES (?, ?, ?, ?, ?, ?, ?, ?);`, [
                Database.generateID(32),
                guid,
                requestGUID,
                consumerGUID,
                deviceGUID,
                ipAddress,
                protocolAddressKeyIdentifier,
                rawRequest
            ], (err) => {
                if (err) {
                    return reject(err);
                }
                else {
                    resolve();
                }
            });
        });
    }

    createAdvertisement(guid, type, category,
                        name, url, fundingAddress, budgetUSD, budgetMLX,
                        bidImpressionUSD, bidImpressionMLX, expiration, attributes) {
        const typeGUID     = this.normalizationRepository.get(type);
        const categoryGUID = this.normalizationRepository.get(category);
        const statements   = [
            [
                `INSERT INTO advertisement_advertiser.advertisement (advertisement_guid,
                                                                     advertisement_type_guid,
                                                                     advertisement_category_guid,
                                                                     advertisement_name,
                                                                     advertisement_url,
                                                                     protocol_address_funding,
                                                                     budget_daily_usd,
                                                                     budget_daily_mlx,
                                                                     bid_impression_usd,
                                                                     bid_impression_mlx,
                                                                     expiration)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
                guid,
                typeGUID,
                categoryGUID,
                name,
                url,
                fundingAddress,
                budgetUSD,
                budgetMLX,
                bidImpressionUSD,
                bidImpressionMLX,
                expiration
            ]
        ];

        attributes.forEach(attribute => {
            statements.push([
                `INSERT INTO advertisement_advertiser.advertisement_attribute
                 (advertisement_attribute_guid,
                  advertisement_guid,
                  attribute_type_guid,
                  object_guid,
                  object_key,
                  value)
                 VALUES (?, ?, ?, ?, ?, ?);`,
                attribute.attribute_guid,
                guid,
                this.normalizationRepository.get(attribute.attribute_type),
                this.normalizationRepository.get(attribute.object),
                attribute.object_key,
                attribute.value
            ]);
        });

        return this.database.runBatchAsync(statements)
                   .then(() => {

                       this.advertisementGUIDCache.add(guid);

                       return {
                           advertisement_guid      : guid,
                           advertisement_type      : type,
                           advertisement_category  : category,
                           advertisement_name      : name,
                           advertisement_url       : url,
                           protocol_address_funding: fundingAddress,
                           budget_daily_usd        : budgetUSD,
                           budget_daily_mlx        : budgetMLX,
                           bid_impression_usd      : bidImpressionUSD,
                           bid_impression_mlx      : bidImpressionMLX,
                           expiration,
                           attributes
                       };
                   });
    }

    logAdvertisementClick(guid, requestGUID, consumerGUID, protocolAddressKeyIdentifier, ipAddress, expiration) {
        return new Promise((resolve, reject) => {
            this.database.run(`INSERT INTO advertisement_advertiser.advertisement_click_log
                               (log_guid, advertisement_guid,
                                advertisement_request_guid,
                                tangled_guid_consumer,
                                protocol_address_key_identifier,
                                ip_address_consumer, expiration)
                               VALUES (?, ?, ?, ?, ?, ?, ?)`, [
                Database.generateID(32),
                guid,
                requestGUID,
                consumerGUID,
                protocolAddressKeyIdentifier,
                ipAddress,
                expiration
            ], (err) => {
                if (err) {
                    return reject(err);
                }
                resolve();
            });
        });
    }


    getAdvertisementById(where) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery('SELECT * FROM advertisement_advertiser.advertisement', where);
            this.database.get(sql, parameters, (err, advertisement) => {
                if (err) {
                    return reject(err);
                }
                resolve(advertisement);
            });
        });
    }

    updateAdvertisement(guid, type, category,
                        name, url, fundingAddress, budgetUSD, budgetMLX,
                        bidImpressionUSD, bidImpressionMLX, expiration, attributes) {
        const typeGUID     = this.normalizationRepository.get(type);
        const categoryGUID = this.normalizationRepository.get(category);
        const statements   = [
            [
                `UPDATE advertisement_advertiser.advertisement
                 SET advertisement_type_guid     = ?,
                     advertisement_category_guid = ?,
                     advertisement_name          = ?,
                     advertisement_url           = ?,
                     protocol_address_funding    = ?,
                     budget_daily_usd            = ?,
                     budget_daily_mlx            = ?,
                     bid_impression_usd          = ?,
                     bid_impression_mlx          = ?,
                     expiration                  = ?
                 WHERE advertisement_guid = ?;`,
                typeGUID,
                categoryGUID,
                name,
                url,
                fundingAddress,
                budgetUSD,
                budgetMLX,
                bidImpressionUSD,
                bidImpressionMLX,
                expiration,
                guid
            ]
        ];

        attributes.forEach(attribute => {
            statements.push([
                `UPDATE advertisement_advertiser.advertisement_attribute
                 SET value = ?
                 WHERE advertisement_attribute_guid = ?;`,
                attribute.value,
                attribute.attribute_guid
            ]);
        });

        return this.database.runBatchAsync(statements)
                   .then(() => ({
                       advertisement_guid      : guid,
                       advertisement_type      : type,
                       advertisement_category  : category,
                       advertisement_name      : name,
                       advertisement_url       : url,
                       protocol_address_funding: fundingAddress,
                       budget_daily_usd        : budgetUSD,
                       budget_daily_mlx        : budgetMLX,
                       bid_impression_usd      : bidImpressionUSD,
                       bid_impression_mlx      : bidImpressionMLX,
                       expiration,
                       attributes
                   }));

    }


    getAdvertisement(where) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery('SELECT * FROM advertisement_advertiser.advertisement', where);
            this.database.get(sql, parameters, (err, data) => {
                if (err) {
                    return reject(err);
                }
                resolve(data);
            });
        });
    }

    listAdvertisement(where) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery('SELECT * FROM advertisement_advertiser.advertisement', where);
            this.database.all(sql, parameters, (err, data) => {
                if (err) {
                    return reject(err);
                }
                resolve(data);
            });
        });
    }

    getAdvertisementList(where) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery('SELECT * FROM advertisement_advertiser.advertisement', where);
            this.database.all(sql, parameters, (err, data) => {
                if (err) {
                    return reject(err);
                }
                resolve(data);
            });
        });
    }

    getAdvertisementRequestLog(where) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery('SELECT * FROM advertisement_advertiser.advertisement_request_log', where);
            this.database.get(sql, parameters, (err, data) => {
                if (err) {
                    return reject(err);
                }
                resolve(data);
            });
        });
    }

    listAdvertisementRequestLog(where) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery('SELECT * FROM advertisement_advertiser.advertisement_request_log', where);
            this.database.all(sql, parameters, (err, data) => {
                if (err) {
                    return reject(err);
                }
                resolve(data);
            });
        });
    }

    listAdvertisementLedger(where, limit) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery('SELECT * FROM advertisement_advertiser.advertisement_ledger', where, undefined, limit);
            this.database.all(sql, parameters, (err, data) => {
                if (err) {
                    return reject(err);
                }
                resolve(data);
            });
        });
    }

    listAdvertisementLedgerMissingPayment(limit) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery('SELECT * FROM advertisement_ledger l JOIN advertisement_request_log r USING (advertisement_guid, advertisement_request_guid) WHERE l.tx_address_deposit_vout_md5 is NULL AND r.status = 1', undefined, undefined, limit);
            this.database.all(sql, parameters, (err, data) => {
                if (err) {
                    return reject(err);
                }
                resolve(data);
            });
        });
    }

    getAdvertisementLedger(where) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery('SELECT * FROM advertisement_ledger l INNER JOIN advertisement_ledger_attribute a on l.ledger_guid = a.ledger_guid', where);
            this.database.all(sql, parameters, (err, data) => {
                if (err) {
                    return reject(err);
                }

                if (!data || data.length === 0) {
                    return resolve();
                }

                const advertisementLedgerData         = _.pick(data[0], [
                    'ledger_id',
                    'ledger_guid',
                    'ledger_guid_pair',
                    'advertisement_guid',
                    'advertisement_request_guid',
                    'transaction_type_guid',
                    'tx_address_deposit_vout_md5',
                    'currency_guid',
                    'deposit',
                    'withdrawal',
                    'price_usd',
                    'status',
                    'create_date'
                ]);
                advertisementLedgerData['attributes'] = [];
                data.forEach(row => {
                    advertisementLedgerData.attributes.push(_.pick(row, [
                        'ledger_attribute_id',
                        'ledger_attribute_guid',
                        'ledger_guid',
                        'attribute_type_guid',
                        'object_guid',
                        'object_key',
                        'value',
                        'status',
                        'create_date'
                    ]));
                });

                resolve(advertisementLedgerData);
            });
        });
    }

    listAdvertisementLedgerByLedgerGUID(ledgerGUIDList) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery('SELECT * FROM advertisement_ledger l INNER JOIN advertisement_ledger_attribute a on l.ledger_guid = a.ledger_guid', {'l.ledger_guid_in': ledgerGUIDList});
            this.database.all(sql, parameters, (err, data) => {
                if (err) {
                    return reject(err);
                }

                if (!data || data.length === 0) {
                    return resolve();
                }

                const advertisementLedgerData = {};
                data.forEach(row0 => {
                    if (advertisementLedgerData[row0.ledger_guid]) {
                        return;
                    }

                    advertisementLedgerData[row0.ledger_guid]               = _.pick(row0, [
                        'ledger_id',
                        'ledger_guid',
                        'ledger_guid_pair',
                        'advertisement_guid',
                        'advertisement_request_guid',
                        'transaction_type_guid',
                        'tx_address_deposit_vout_md5',
                        'currency_guid',
                        'deposit',
                        'withdrawal',
                        'price_usd',
                        'status',
                        'create_date'
                    ]);
                    advertisementLedgerData[row0.ledger_guid]['attributes'] = [];
                    data.forEach(row1 => {
                        if (row0.ledger_guid !== row1.ledger_guid) {
                            return;
                        }
                        advertisementLedgerData[row0.ledger_guid].attributes.push(_.pick(row1, [
                            'ledger_attribute_id',
                            'ledger_attribute_guid',
                            'ledger_guid',
                            'attribute_type_guid',
                            'object_guid',
                            'object_key',
                            'value',
                            'status',
                            'create_date'
                        ]));
                    });
                });

                resolve(Object.values(advertisementLedgerData));
            });
        });
    }

    addAdvertisementPayment(advertisementGUID, requestGUID, mlxAmount, transactionType, attributes = []) {
        const ledgerGUID          = Database.generateID(32);
        const ledgerPairGUID      = Database.generateID(32);
        const transactionTypeGUID = this.normalizationRepository.get(transactionType);
        const mlxCurrencyGUID     = this.normalizationRepository.get('mlx');
        const usdAmount           = (mlxAmount / config.MILLIX_USD_VALUE).toFixed(2);

        const sql    = `INSERT INTO advertisement_advertiser.advertisement_ledger
                        (ledger_guid,
                         advertisement_guid,
                         advertisement_request_guid,
                         transaction_type_guid,
                         tx_address_deposit_vout_md5,
                         currency_guid,
                         withdrawal,
                         price_usd)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?);
        `;
        const params = [
            ledgerGUID,
            advertisementGUID,
            requestGUID,
            transactionTypeGUID,
            null,
            mlxCurrencyGUID,
            mlxAmount,
            usdAmount
        ];

        if (attributes.length === 0) {
            return new Promise((resolve, reject) => {
                this.database.run(sql, params, (err) => {
                    if (err) {
                        return reject(err);
                    }

                    resolve({
                        ledger_guid               : ledgerGUID,
                        ledger_guid_pair          : ledgerPairGUID,
                        advertisement_guid        : advertisementGUID,
                        advertisement_request_guid: requestGUID,
                        attributes
                    });
                });
            });
        }

        const statements = [
            [ // payment sent to consumer
                sql,
                ...params
            ]
        ];

        attributes.forEach(attribute => {
            statements.push([
                `INSERT INTO advertisement_advertiser.advertisement_ledger_attribute
                 (ledger_attribute_guid,
                  ledger_guid,
                  attribute_type_guid,
                  object_guid,
                  object_key,
                  value)
                 VALUES (?, ?, ?, ?, ?, ?);`,
                Database.generateID(32),
                ledgerGUID,
                this.normalizationRepository.get(attribute.attribute_type),
                this.normalizationRepository.get(attribute.object),
                attribute.object_key,
                attribute.value
            ]);
        });

        return this.database.runBatchAsync(statements)
                   .then(() => ({
                       ledger_guid               : ledgerGUID,
                       ledger_guid_pair          : ledgerPairGUID,
                       advertisement_guid        : advertisementGUID,
                       advertisement_request_guid: requestGUID,
                       attributes
                   }));
    }

    updateAdvertisementLedgerWithPayment(transaction, advertisementLedgerOutputList) {
        const statements                          = [];
        const data                                = [];
        const feeOutput                           = _.find(transaction.transaction_output_list, {output_position: -1});
        const feeAddress                          = `${feeOutput.address_base}${feeOutput.address_version}${feeOutput.address_key_identifier}`;
        const feeTransactionAddressDepositVOutMd5 = objectHash.getMD5Buffer(`${transaction.transaction_id}${feeAddress}${feeOutput.output_position}${feeOutput.amount}`).toString('hex');
        const feeLedgerGUID                       = Database.generateID(32);
        const pairLedgerGUID                      = Database.generateID(32);
        const feeTransactionTypeGUID              = this.normalizationRepository.get('expense:operation:protocol fee');
        const mlxCurrencyGUID                     = this.normalizationRepository.get('mlx');
        const feeMLXAmount                        = feeOutput.amount;
        const feeUSDAmount                        = feeMLXAmount / config.MILLIX_USD_VALUE;

        advertisementLedgerOutputList.forEach((advertisementLedgerOutput, outputPosition) => {
            const address                          = `${advertisementLedgerOutput.output.address_base}${advertisementLedgerOutput.output.address_version}${advertisementLedgerOutput.output.address_key_identifier}`;
            const transactionAddressDepositVOutMd5 = objectHash.getMD5Buffer(`${transaction.transaction_id}${address}${outputPosition}${advertisementLedgerOutput.output.amount}`).toString('hex');
            data.push({
                advertisement_request_guid : advertisementLedgerOutput.advertisement_ledger.advertisement_request_guid,
                advertisement_guid         : advertisementLedgerOutput.advertisement_ledger.advertisement_guid,
                protocol_address_hash      : address,
                protocol_transaction_id    : transaction.transaction_id,
                protocol_output_position   : outputPosition,
                tx_address_deposit_vout_md5: transactionAddressDepositVOutMd5,
                deposit                    : advertisementLedgerOutput.advertisement_ledger.withdrawal,
                price_usd                  : advertisementLedgerOutput.advertisement_ledger.price_usd
            });
            statements.push(
                [
                    `UPDATE advertisement_advertiser.advertisement_ledger
                     SET tx_address_deposit_vout_md5 = ?,
                         ledger_guid_pair            = ?
                     WHERE ledger_guid = ?`,
                    transactionAddressDepositVOutMd5,
                    pairLedgerGUID,
                    advertisementLedgerOutput.advertisement_ledger.ledger_guid
                ],
                [
                    `INSERT INTO advertisement_advertiser.advertisement_ledger_attribute
                     (ledger_attribute_guid,
                      ledger_guid,
                      attribute_type_guid,
                      value)
                     VALUES (?, ?, ?, ?);`,
                    Database.generateID(32),
                    advertisementLedgerOutput.advertisement_ledger.ledger_guid,
                    this.normalizationRepository.get('protocol_transaction_id'),
                    transaction.transaction_id
                ],
                [
                    `INSERT INTO advertisement_advertiser.advertisement_ledger_attribute
                     (ledger_attribute_guid,
                      ledger_guid,
                      attribute_type_guid,
                      value)
                     VALUES (?, ?, ?, ?);`,
                    Database.generateID(32),
                    advertisementLedgerOutput.advertisement_ledger.ledger_guid,
                    this.normalizationRepository.get('protocol_output_position'),
                    outputPosition
                ]);
        });

        statements.push([ // payment fee
                `INSERT INTO advertisement_advertiser.advertisement_ledger
                 (ledger_guid,
                  ledger_guid_pair,
                  advertisement_guid,
                  advertisement_request_guid,
                  transaction_type_guid,
                  tx_address_deposit_vout_md5,
                  currency_guid,
                  withdrawal,
                  price_usd)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
                `,
                feeLedgerGUID,
                pairLedgerGUID,
                null,
                null,
                feeTransactionTypeGUID,
                feeTransactionAddressDepositVOutMd5,
                mlxCurrencyGUID,
                feeMLXAmount,
                feeUSDAmount
            ],
            [
                `INSERT INTO advertisement_advertiser.advertisement_ledger_attribute
                 (ledger_attribute_guid,
                  ledger_guid,
                  attribute_type_guid,
                  value)
                 VALUES (?, ?, ?, ?);`,
                Database.generateID(32),
                feeLedgerGUID,
                this.normalizationRepository.get('protocol_transaction_id'),
                transaction.transaction_id
            ],
            [
                `INSERT INTO advertisement_advertiser.advertisement_ledger_attribute
                 (ledger_attribute_guid,
                  ledger_guid,
                  attribute_type_guid,
                  value)
                 VALUES (?, ?, ?, ?);`,
                Database.generateID(32),
                feeLedgerGUID,
                this.normalizationRepository.get('protocol_output_position'),
                -1
            ]);

        return this.database.runBatchAsync(statements)
                   .then(() => data);
    }

    addAdvertisementLedgerAttributes(ledgerGUID, attributes) {
        const statements = [];

        attributes.forEach(attribute => {
            statements.push([
                `INSERT INTO advertisement_advertiser.advertisement_ledger_attribute
                 (ledger_attribute_guid,
                  ledger_guid,
                  attribute_type_guid,
                  object_guid,
                  object_key,
                  value)
                 VALUES (?, ?, ?, ?, ?, ?);`,
                Database.generateID(32),
                ledgerGUID,
                this.normalizationRepository.get(attribute.attribute_type),
                this.normalizationRepository.get(attribute.object),
                attribute.object_key,
                attribute.value
            ]);
        });

        return this.database.runBatchAsync(statements)
                   .then(() => ({
                       ledger_guid: ledgerGUID,
                       attributes
                   }));
    }


    pruneAdvertisementPendingPayment(timestamp) {
        return new Promise((resolve, reject) => {
            this.database.run(`DELETE
                               FROM advertisement_advertiser.advertisement_ledger
                               WHERE tx_address_deposit_vout_md5 IS NULL
                                 AND create_date <= ?`, [timestamp], (err) => {
                if (err) {
                    console.log('[database] error', err);
                    return reject(err);
                }

                resolve();
            });
        });
    }

    countPendingPayment() {
        return new Promise((resolve, reject) => {
            this.database.get(`SELECT count(1) as total
                               FROM advertisement_advertiser.advertisement_ledger
                               WHERE tx_address_deposit_vout_md5 IS NULL`, [], (err, data) => {
                if (err) {
                    return reject();
                }
                return resolve(data.total);
            });
        });
    }

    resetAd(where) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildUpdate('UPDATE advertisement_advertiser.advertisement_request_log', {status: 0}, where);
            this.database.run(sql, parameters, (err) => {
                if (err) {
                    console.log('[database] error', err);
                    return reject(err);
                }

                resolve();
            });
        });
    }

    _runInBatches(sql, parameters, batchSize = 10000) {
        // the statement must end with "LIMIT ?". each batch is a separate statement, so other queries can run in between
        return new Promise((resolve, reject) => {
            let total      = 0;
            const runBatch = () => {
                this.database.run(sql, [
                    ...parameters,
                    batchSize
                ], function(err) {
                    if (err) {
                        console.log('[database] error', err);
                        return reject(err);
                    }

                    total += this.changes;
                    if (this.changes < batchSize) {
                        return resolve(total);
                    }
                    setImmediate(runBatch);
                });
            };
            runBatch();
        });
    }

    expireAdvertisementRequestLog(timestamp) {
        // a log with a pending payment stays active, so the payment can still be settled
        return this._runInBatches(`UPDATE advertisement_advertiser.advertisement_request_log
                                   SET status = 0
                                   WHERE log_id IN (SELECT r.log_id
                                                    FROM advertisement_advertiser.advertisement_request_log r
                                                    WHERE r.status = 1
                                                      AND r.create_date <= ?
                                                      AND NOT EXISTS(SELECT 1
                                                                     FROM advertisement_advertiser.advertisement_ledger l
                                                                     WHERE l.advertisement_guid = r.advertisement_guid
                                                                       AND l.advertisement_request_guid = r.advertisement_request_guid
                                                                       AND l.tx_address_deposit_vout_md5 IS NULL)
                                                    LIMIT ?)`, [timestamp]);
    }

    pruneAdvertisementRequestLog(timestamp) {
        return this._runInBatches(`DELETE
                                   FROM advertisement_advertiser.advertisement_request_log
                                   WHERE log_id IN (SELECT log_id
                                                    FROM advertisement_advertiser.advertisement_request_log
                                                    WHERE status = 0
                                                      AND create_date <= ?
                                                    LIMIT ?)`, [timestamp]);
    }

    listAdvertisementSpend(timestamp) {
        return new Promise((resolve, reject) => {
            this.database.all(`SELECT advertisement_guid, SUM(withdrawal) AS spend_mlx
                               FROM advertisement_advertiser.advertisement_ledger
                               WHERE advertisement_guid IS NOT NULL
                                 AND create_date >= ?
                               GROUP BY advertisement_guid`,
                [timestamp],
                (err, data) => {
                    if (err) {
                        console.log('[database] error', err);
                        return reject(err);
                    }

                    resolve(data);
                });
        });
    }

    getAdvertisementAttributes(where = {}) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery('SELECT * FROM advertisement_advertiser.advertisement_attribute', where);
            this.database.all(sql, parameters, (err, data) => {
                if (err) {
                    return reject(err);
                }

                data.map(attribute => {
                    attribute.attribute_type = this.normalizationRepository.getType(attribute.attribute_type_guid);
                    attribute.object         = this.normalizationRepository.getType(attribute.object_guid);
                });

                resolve(data);
            });
        });
    }

    cacheAdvertisementGUID(data) {
        data.forEach(advertisement => {
            this.advertisementGUIDCache.add(advertisement.advertisement_guid);
        });
    }

    getAdvertisementGUIDCached() {
        return this.advertisementGUIDCache;
    }

    cacheAdvertisementAttributes(data) {
        data.forEach(attribute => {
            const attributeValue = {
                attribute_guid: attribute.advertisement_attribute_guid,
                attribute_type: this.normalizationRepository.getType(attribute.attribute_type_guid),
                object        : this.normalizationRepository.getType(attribute.object_guid),
                value         : attribute.value
            };

            if (!this.advertismentAttributeCache[attribute.advertisement_guid]) {
                this.advertismentAttributeCache[attribute.advertisement_guid] = [attributeValue];
            }
            else {
                this.advertismentAttributeCache[attribute.advertisement_guid].push(attributeValue);
            }
        });
    }

    _buildConsumerAdvertisementList(data) {
        return new Promise((resolve, reject) => {

            if (data.length === 0) {
                return resolve(data);
            }

            const advertisements = {};
            data.forEach(advertisement => {
                advertisements[advertisement.advertisement_guid] = {
                    advertisement_request_guid: advertisement.advertisement_request_guid,
                    advertisement_guid        : advertisement.advertisement_guid,
                    advertisement_type        : this.normalizationRepository.getType(advertisement.advertisement_type_guid),
                    advertisement_category    : this.normalizationRepository.getType(advertisement.advertisement_category_guid),
                    advertisement_name        : advertisement.advertisement_name,
                    advertisement_url         : advertisement.advertisement_url,
                    protocol_address_funding  : advertisement.protocol_address_funding,
                    budget_daily_usd          : advertisement.budget_daily_usd,
                    budget_daily_mlx          : advertisement.budget_daily_mlx,
                    bid_impression_usd        : advertisement.bid_impression_usd,
                    bid_impression_mlx        : advertisement.bid_impression_mlx,
                    expiration                : advertisement.expiration,
                    attributes                : []
                };
            });

            const advertisementGUIDs        = _.keys(advertisements);
            const advertisementGUIDToRemove = [];
            _.each(advertisementGUIDs, advertisementGUID => {
                if (this.advertismentAttributeCache[advertisementGUID]) {
                    advertisements[advertisementGUID].attributes.push(...this.advertismentAttributeCache[advertisementGUID]);
                    advertisementGUIDToRemove.push(advertisementGUID);
                }
            });

            _.pull(advertisementGUIDs, ...advertisementGUIDToRemove);

            if (advertisementGUIDs.length === 0) {
                resolve(_.values(advertisements));
                return;
            }

            console.log('[database] warn: loading missing advertisement attributes. total: ' + advertisementGUIDs.length + ' current cache size: ' + _.keys(this.advertismentAttributeCache).length);

            this.database.all(`SELECT *
                               FROM advertisement_advertiser.advertisement_attribute
                               WHERE advertisement_guid IN (${advertisementGUIDs.map(() => '?').join(',')})`, advertisementGUIDs, (err, data) => {
                if (err) {
                    return reject(err);
                }

                this.cacheAdvertisementAttributes(data);

                _.each(advertisementGUIDs, advertisementGUID => this.advertismentAttributeCache[advertisementGUID] && advertisements[advertisementGUID].attributes.push(...this.advertismentAttributeCache[advertisementGUID]));

                resolve(_.values(advertisements));
            });
        });
    }

    addAdvertisementNetwork(networkGuid,
                            networkName,
                            networkDomain,
                            budgetDailyUSD,
                            budgetDailyMLX,
                            addressHash,
                            addressKeyPublic) {
        return new Promise((resolve, reject) => {
            this.database.run(`INSERT
            OR REPLACE INTO advertisement_advertiser.advertisement_network (
                    network_guid, network_name, network_domain, budget_daily_usd, budget_daily_mlx, protocol_address_hash, protocol_address_key_public
                    ) VALUES (?, ?, ?, ?, ?, ?, ?)`, [
                networkGuid,
                networkName,
                networkDomain,
                budgetDailyUSD,
                budgetDailyMLX,
                addressHash,
                addressKeyPublic
            ], (err) => {
                if (err) {
                    console.log('[database] error', err);
                    return reject(err);
                }

                resolve();
            });
        });
    }

    getAdvertisementNetwork(where) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery('SELECT * FROM advertisement_advertiser.advertisement_network', where);
            this.database.get(sql, parameters, (err, advertisementNetwork) => {
                if (err) {
                    return reject(err);
                }
                resolve(advertisementNetwork);
            });
        });
    }



    updateAdvertisementNetworkRequest(set, where) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildUpdate('UPDATE advertisement_advertiser.advertisement_network_request_log', set, where);
            this.database.all(sql, parameters, (err, data) => {
                if (err) {
                    return reject(err);
                }
                return resolve(data);
            });
        });
    }
    listAdvertisementNetworkRequest(where) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery(`SELECT advertisement_network_request_log.*,
                                                  l.ledger_id,
                                                  l.ledger_guid,
                                                  l.ledger_guid_pair,
                                                  l.advertisement_request_guid,
                                                  l.transaction_type_guid,
                                                  l.tx_address_deposit_vout_md5,
                                                  l.currency_guid,
                                                  l.deposit,
                                                  l.withdrawal,
                                                  l.price_usd
                                           FROM advertisement_advertiser.advertisement_network_request_log
                                                    LEFT JOIN advertisement_advertiser.advertisement_ledger l
                                                              USING (advertisement_request_guid)`, where);
            this.database.all(sql, parameters, (err, advertisementNetworkRequestList) => {
                if (err) {
                    return reject(err);
                }
                resolve(advertisementNetworkRequestList);
            });
        });
    }

    logAdvertisementNetworkAdvertisementRequestList(advertisementNetworkAdvertisementRequestLog) {
        if (advertisementNetworkAdvertisementRequestLog.length === 0) {
            return Promise.resolve();
        }

        const statements = [];

        advertisementNetworkAdvertisementRequestLog.forEach(networkAdvertisementRequest => {
            statements.push([
                `INSERT INTO advertisement_advertiser.advertisement_network_request_log
                 (log_guid,
                  advertisement_guid,
                  advertisement_url,
                  advertisement_request_guid,
                  network_guid,
                  network_guid_device,
                  ip_address_device,
                  advertisement_request_raw,
                  bid_impression_mlx,
                  count_impression,
                  expiration)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
                networkAdvertisementRequest.log_guid,
                networkAdvertisementRequest.advertisement_guid,
                networkAdvertisementRequest.advertisement_url,
                networkAdvertisementRequest.advertisement_request_guid,
                networkAdvertisementRequest.network_guid,
                networkAdvertisementRequest.network_guid_device,
                networkAdvertisementRequest.ip_address_device,
                networkAdvertisementRequest.advertisement_request_raw,
                networkAdvertisementRequest.bid_impression_mlx,
                networkAdvertisementRequest.count_impression,
                networkAdvertisementRequest.expiration
            ]);
        });

        return this.database.runBatchAsync(statements);
    }

    fillAdvertisementAttributes(advertisementList) {
        return this._buildConsumerAdvertisementList(advertisementList);
    }

    /**
     * the ads with what each did over its lifetime (advertisement_balance) and
     * since a time: the requests and clicks logged and what was paid out
     * (advertisement_ledger.withdrawal, pending rows included, as an ad's
     * budget counts them); every ad, or the ones named
     * @param advertisementGuidList null for every ad
     * @param since                 unix seconds
     */
    listAdvertisementPerformance(advertisementGuidList, since) {
        const named = Array.isArray(advertisementGuidList);
        const sql   = `SELECT a.advertisement_guid, a.advertisement_name, a.advertisement_url, a.protocol_address_funding, a.status,
                a.budget_daily_mlx, a.bid_impression_mlx, a.create_date,
                IFNULL(b.request_count, 0) AS request_count, IFNULL(b.impression_count, 0) AS impression_count,
                IFNULL(b.click_count, 0) AS click_count, IFNULL(b.spent_mlx_sum, 0) AS spent_mlx_sum,
                (SELECT COUNT(*) FROM advertisement_advertiser.advertisement_request_log r WHERE r.advertisement_guid = a.advertisement_guid AND r.create_date >= ?1) AS request_count_since,
                (SELECT COUNT(*) FROM advertisement_advertiser.advertisement_click_log c WHERE c.advertisement_guid = a.advertisement_guid AND c.create_date >= ?1) AS click_count_since,
                (SELECT IFNULL(SUM(l.withdrawal), 0) FROM advertisement_advertiser.advertisement_ledger l WHERE l.advertisement_guid = a.advertisement_guid AND l.create_date >= ?1) AS withdrawal_since
            FROM advertisement_advertiser.advertisement a
            LEFT JOIN advertisement_advertiser.advertisement_balance b ON b.advertisement_guid = a.advertisement_guid
            ${named ? `WHERE a.advertisement_guid IN (${advertisementGuidList.map((_, i) => `?${i + 2}`).join(',')})` : ''}
            ORDER BY a.create_date DESC`;
        return this._all(sql, [since, ...(named ? advertisementGuidList : [])]);
    }

    _all(sql, parameters) {
        return new Promise((resolve, reject) => this.database.all(sql, parameters, (err, rows) => err ? reject(err) : resolve(rows)));
    }
}
