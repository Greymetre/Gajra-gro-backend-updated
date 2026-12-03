import { Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { CronHelper } from 'src/common/utils/helper.service';
import { DashboardService } from 'src/services/dashboard.service';

@Injectable()
export class CronService {
  constructor(private readonly cronHelper: CronHelper,) {} 
  @Cron(`30 5 * * * `) 

  async cronJob() {
    if (process.env.ENABLE_CRON_JOBS === 'false') return;
    try {
      console.log('Cron job executed!');
      await this.cronHelper.cronFunction();
    } catch (error) {
      console.error('Error in the cron job:', error);
    }
  };



  @Cron('0 * * * *') 
  async cronJobForTransaction() {
    if (process.env.ENABLE_CRON_JOBS === 'false') return;
    try {

      await this.cronHelper.cronJobForTransaction();

    } catch (error) {
      console.error('Error in the cron job:', error);
    }
  }

  // Full product price sync to SFA once a day; every change is already pushed right away
  @Cron('0 2 * * *')
  async cronJobForSfaProductPrices() {
    if (process.env.ENABLE_CRON_JOBS === 'false') return;
    try {
      console.log('SFA product price sync', await this.cronHelper.syncProductPricesToSfa());
    } catch (error) {
      console.error('Error in the cron job:', error);
    }
  }

  // SFA pushes every location change right away (sfa-sync/locations); this nightly full pull
  // only repairs anything a failed push missed
  @Cron('30 2 * * *')
  async cronJobForSfaLocationsFull() {
    if (process.env.ENABLE_CRON_JOBS === 'false') return;
    try {
      console.log('SFA location full sync', JSON.stringify(await this.cronHelper.syncLocationsFromSfa(true)));
    } catch (error) {
      console.error('Error in the cron job:', error);
    }
  }

  // Mechanic loyalty category (Platinum .. Bronze) on the 12 months ending last month; a category change
  // (e.g. Gold -> Platinum) shows in the CRM after this run
  @Cron('0 3 * * *')
  async cronJobForMechanicCategory() {
    if (process.env.ENABLE_CRON_JOBS === 'false') return;
    try {
      console.log('Mechanic category refresh', JSON.stringify(await this.cronHelper.refreshMechanicCategories()));
    } catch (error) {
      console.error('Error in the cron job:', error);
    }
  }

  // Cashfree account statement into the Cashfree Report
  @Cron('*/30 * * * *')
  async cronJobForCashfreeAccountStatement() {
    if (process.env.ENABLE_CRON_JOBS === 'false') return;
    try {
      await this.cronHelper.syncCashfreeAccountStatement();
    } catch (error) {
      console.error('Error in the Cashfree account statement cron:', error?.message);
    }
  }

  // Cashfree payouts marked Success can be reversed by the bank later
  @Cron('15 * * * *')
  async cronJobForCashfreeReversals() {
    if (process.env.ENABLE_CRON_JOBS === 'false') return;
    try {
      await this.cronHelper.checkCashfreeReversals();
    } catch (error) {
      console.error('Error in the Cashfree reversal cron:', error?.message);
    }
  }

  @Cron('* * * * *')
  async cronJobForGajraGro() {
    if (process.env.ENABLE_CRON_JOBS === 'false') return;
    try {
      console.log("add new User")
      await this.cronHelper.insertManyUsers();
      await this.cronHelper.bulkCustomerInsert();
      await this.cronHelper.checkCashfreeOrderStatus();
    } catch (error) {
      console.error('Error in the cron job:', error);
    }
  }
}

