import { BadRequestException, Injectable, InternalServerErrorException, UnauthorizedException, NotFoundException, ConflictException } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { Model } from "mongoose";
import { Customer, CustomerDocument } from "../entities/customer.entity";
import { CreateCustomerDto, StatusCustomerDto, UpdateCustomerDto, UserAssignToCustomerDto, ParentAssignToCustomerDto, } from "../user/customers/dto/request-customer.dto";
import { GetCustomerInfoDto, GetAllCustomerDto, } from "../user/customers/dto/response-customer.dto";
import { Request } from "express";
import { destroyCustomerToken, generateCustomerToken, getAuthUserInfo, getCustomerAuthInfo } from "../common/utils/jwt.helper";
import { PushNotification } from "src/common/utils/helper.service";
import * as bcrypt from "bcrypt";
import { AddressDTO } from "src/dto/address-dto";
import { CustomerKycInfoDTO } from "src/dto/kyc-info-dto";
import { CustomerJwtTokenInterface } from "src/common/interfaces/jwt.token.interface";

import { changePasswordRequestDto, CreatePasswordRequestDto, EmailRequestDto, LoginMobileRequestDto, LoginRequestDto, LoginWithOtpRequestDto, MobileRequestDto, passwordRequestDto } from "src/dto/auth-dto";
import { LoginResponseDto } from "src/loyalty/auth/dto/auth.response.dto";
const ObjectId = require("mongoose").Types.ObjectId;
import * as jwt from "jsonwebtoken";
import { CustomerAvatarDto, CustomerDto, CustomerIdArrayDTO, CustomerListWithStatusDTO, CustomerPersonalDetailsDto, CustomersImportDto, FilterPaginationCustomerDto, KycCheckedDTO, KycRejectDTO, KycVerifiedDTO, } from "src/dto/customer-dto";
import { CustomerSurveyDataDTO } from "src/dto/survey-data-dto";
import { SettingCustomer, SettingCustomerDocument, } from "src/entities/setting.customer.entity";
import { SettingProject, SettingProjectDocument, } from "src/entities/setting.project.entity";
import { Transaction, TransactionDocument, } from "src/entities/transaction.entity";
import { OtpLog, OtpLogDocument } from 'src/entities/otplog.entity';
import { User, UserDocument } from '../entities/users.entity';
import { Remark, RemarkDocument, } from "src/entities/remark.entity";
import { BankInfoDTO, UpiInfoDTO, UpiVerifiedDTO } from "src/dto/bank-info-dto";
import { async } from "rxjs";
import { SendOTPMessage } from "src/common/utils/send.message";
import axios from "axios";
import { normalizeMobile, sfaRequestConfig, sfaUrl } from "src/common/utils/sfa-client";
import { syncCustomersFromSfa } from "src/common/utils/sfa-customer-sync";
import { MECHANIC_CATEGORIES, nextCategoryGuide, refreshMechanicCategories } from "src/common/utils/mechanic-category";
import { PaginationRequestDto } from "src/dto/pagination-dto";
import { CustomerIdDTO } from "src/dto/dashboard-dto";
import { CustomerViewInterface } from "src/interfaces/customer.interface";
import { AddRemarkDTO } from "src/loyalty/remark/dto/request-remark.dto";
import { deleteCashfreeBeneficiary } from 'src/common/utils/cashfree-payout';
import { normalizeAccountNo, normalizeIfsc, normalizeVpa } from 'src/common/utils/cashfree-beneficiary';
import { verify } from "crypto";
// Google Play review account: fixed OTP, no SMS sent
const PLAY_REVIEW_MOBILE = process.env.PLAY_REVIEW_MOBILE || '9303142046';
const PLAY_REVIEW_OTP = parseInt(process.env.PLAY_REVIEW_OTP || '1234');

@Injectable()
export class CustomersService {
  constructor(
    @InjectModel(Customer.name) private customerModel: Model<CustomerDocument>,
    @InjectModel(SettingCustomer.name) private settingCustomerModel: Model<SettingCustomerDocument>,
    @InjectModel(SettingProject.name) private projectSettingModel: Model<SettingProjectDocument>,
    @InjectModel(Transaction.name) private transactionModel: Model<TransactionDocument>,
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    @InjectModel(OtpLog.name) private otpLogModel: Model<OtpLogDocument>,
    @InjectModel(Remark.name) private remarkModel: Model<RemarkDocument>
  ) {
  }
  public async userLogin(loginDto: LoginRequestDto): Promise<LoginResponseDto> {
    const user = await this.customerModel.findOne({ $or: [{ email: loginDto.username }, { mobile: loginDto.username }], }).select(
      "firmName contactPerson mobile email password customerType loginAt"
    );
    if (!user) {
      throw new BadRequestException("Invalid email or password.");
    }
    const validate = await bcrypt.compare(loginDto.password, user.password);
    if (!validate) {
      throw new UnauthorizedException("Invalid email or password.");
    }
    try {
      const payload: CustomerJwtTokenInterface = JSON.parse(JSON.stringify(user));
      delete payload["password"];
      await this.customerModel.findOneAndUpdate({ _id: user._id },
        {
          $set: {
            deviceInfo: {
              appVersion: loginDto.appVersion,
              deviceToken: loginDto.deviceToken,
              deviceType: loginDto.deviceType,
              deviceName: loginDto.deviceName,
            },
            loginAt: new Date(),
          },
        },
        { new: true, upsert: true, setDefaultsOnInsert: false }
      )
        .lean();
      // const token = await jwt.sign(payload, JWTCLIENTSECRET.JWT_SECRET, {
      //   expiresIn: process.env.JWT_EXPIRED_TIME,
      // });
      const token = await generateCustomerToken(payload);
      return new LoginResponseDto({
        ...payload,
        token: token,
      });
    } catch (err) {
      throw new BadRequestException("Invalid email or password.");
    }
  };

  public async settingInfo(req: Request): Promise<any> {
    try {

      const settingData = await this.projectSettingModel.findOne().select('customerType').exec();;
      if (!settingData) {
        throw new BadRequestException("Customer type not present");
      }
      return settingData;
    } catch (err) {
      throw new BadRequestException(err);
    }
  };

  public async loginUserWithOtp(loginDto: LoginWithOtpRequestDto): Promise<LoginResponseDto> {
    try {
      const otpValidate = await this.otpLogModel.findOne({ mobile: loginDto.username, otp: parseInt(loginDto.otp) }).select('mobile otp').exec()
      const user = await this.customerModel.findOne({ mobile: loginDto.username }).select(
        "firmName firstTimeLogin contactPerson mobile email customerType loginAt otp active");

      if (!otpValidate) {
        throw new BadRequestException("Invalid email or password.");
      } else if (user && user.active === false) {

        let response: any = { active: false };
        return response

      }
      else if (user && user.otp === loginDto.otp) {
        const payload: CustomerJwtTokenInterface = JSON.parse(JSON.stringify(user));

        if (user.firstTimeLogin && loginDto.deviceToken && user.customerType == "Mechanic") {
          // await PushNotification(`${loginDto.deviceToken}`, `50 Welcome Points  💸 💸`, `${user.firmName}, you have successfully earned 50 welcome points in Gajra Gro + Loyalty`, "Redeem History");
          // await PushNotification(`${loginDto.deviceToken}`, `Sign up Successful 💯`, `${user.firmName}, your sign up is successful in Gajra Gro + Loyalty.`, "Dashboard");

          await this.customerModel.findOneAndUpdate({ _id: user._id }, { firstTimeLogin: false })

        }
        await this.customerModel.findOneAndUpdate({ _id: user._id },
          {
            $set: {
              deviceInfo: {
                appVersion: loginDto.appVersion,
                deviceToken: loginDto.deviceToken,
                deviceType: loginDto.deviceType,
                deviceName: loginDto.deviceName,
              },
              otp: '',
              loginAt: new Date(),
            },
          },
          { new: true, upsert: true, setDefaultsOnInsert: false }
        )
          .lean();
        const token = await generateCustomerToken(payload);
        // await this.otpLogModel.deleteMany({ mobile: loginDto.username });

        return new LoginResponseDto({
          ...payload,
          token: token,
        });
      }
      else if (user && otpValidate) {



        return new LoginResponseDto({ userExist: true });
      }
      else if (otpValidate) {
        return new LoginResponseDto({ userExist: false });
      }
      else {
        throw new BadRequestException("Invalid email or password.");
      }

    } catch (err) {
      throw new BadRequestException("Invalid email or password.");
    }
    // const user = await this.customerModel.findOne({ mobile: loginDto.username, otp: loginDto.otp }).select(
    //   "firmName contactPerson mobile email customerType loginAt"
    // );
    // if (!user) {
    //   throw new BadRequestException("Invalid email or password.");
    // }
    // try {
    //   const payload: CustomerJwtTokenInterface = JSON.parse(JSON.stringify(user));
    //   await this.customerModel.findOneAndUpdate({ _id: user._id },
    //     {
    //       $set: {
    //         deviceInfo: {
    //           appVersion: loginDto.appVersion,
    //           deviceToken: loginDto.deviceToken,
    //           deviceType: loginDto.deviceType,
    //           deviceName: loginDto.deviceName,
    //         },
    //         otp: '',
    //         loginAt: new Date(),
    //       },
    //     },
    //     { new: true, upsert: true, setDefaultsOnInsert: false }
    //   )
    //     .lean();
    //   const token = await generateCustomerToken(payload);
    //   // await this.otpLogModel.deleteMany({ mobile: loginDto.username });
    //   return new LoginResponseDto({
    //     ...payload,
    //     token: token,
    //   });
    // } catch (err) {
    //   throw new BadRequestException("Invalid email or password.");
    // }
  };

  public async loginWithMobile(loginDto: LoginMobileRequestDto): Promise<LoginResponseDto> {
    const user = await this.customerModel.findOne({ mobile: loginDto.username }).select(
      "firmName contactPerson mobile email customerType loginAt"
    );
    if (!user) {
      throw new BadRequestException("Invalid email or password.");
    }
    try {
      const payload: CustomerJwtTokenInterface = JSON.parse(JSON.stringify(user));
      await this.customerModel.findOneAndUpdate({ _id: user._id },
        {
          $set: {
            deviceInfo: {
              appVersion: loginDto.appVersion,
              deviceToken: loginDto.deviceToken,
              deviceType: loginDto.deviceType,
              deviceName: loginDto.deviceName,
            },
            loginAt: new Date(),
          },
        },
        { new: true, upsert: true, setDefaultsOnInsert: false }
      )
        .lean();
      const token = await generateCustomerToken(payload);
      return new LoginResponseDto({
        ...payload,
        token: token,
      });
    } catch (err) {
      throw new BadRequestException("Invalid email or password.");
    }
  };

  public async checkMobileExists(mobileDto: MobileRequestDto) {
    const user = await this.customerModel.findOne({ mobile: mobileDto.mobile }).select('verified.setPassword');
    if (!user) {
      return {
        exists: false,
        setPassword: false
      };
    }
    else {
      return {
        exists: true,
        setPassword: user?.verified?.setPassword ? user?.verified?.setPassword : false
      };
    }
  };

  public async checkEmailExists(emailDto: EmailRequestDto) {
    const user = await this.customerModel.findOne({ email: emailDto.email });
    if (!user) {
      return "Email is available";
    }
    throw new BadRequestException("Email is not available");
  };

  public async forgotPassword(emailDto: EmailRequestDto) {
    const user = await this.customerModel.findOne({ email: emailDto.email });
    if (!user) {
      throw new BadRequestException("Email is not available");
    }
    return "Password reset link is sent to your registered email address.";
  };

  public async changePassword(
    req: Request,
    changePasswordDto: changePasswordRequestDto
  ) {
    const authInfo = await getCustomerAuthInfo(req.headers);
    const user = await this.customerModel.findById(authInfo._id);
    if (!user) {
      throw new BadRequestException("User Not found");
    }
    const validate = await bcrypt.compare(
      changePasswordDto.currentPassword,
      user.password
    );
    if (!validate) {
      throw new BadRequestException("Invalid password.");
    }
    const saltOrRounds = 10;
    user.password = await bcrypt.hash(changePasswordDto.password, saltOrRounds);
    if (user.save()) {
      return "Password Update Succiessfully";
    }
    throw new BadRequestException("Error in Password Update");
  };

  public async createNewPassword(createPasswordDto: CreatePasswordRequestDto) {
    const saltOrRounds = 10;
    createPasswordDto.password = await bcrypt.hash(createPasswordDto.password, saltOrRounds);
    return await this.customerModel.findOneAndUpdate({ mobile: createPasswordDto.username },
      { $set: { password: createPasswordDto.password, "verified.setPassword": true } },
      { new: true, useFindAndModify: false }
    )
      .then((customer) => {
        if (!customer) throw new BadRequestException("User Not found");
        return customer.verified;
      });
  };

  public async resetPassword(req: Request, passwordDto: passwordRequestDto) {
    const authInfo = await getCustomerAuthInfo(req.headers);
    const user = await this.customerModel.findById(authInfo._id);
    if (!user) {
      throw new BadRequestException("User Not found");
    }
    const saltOrRounds = 10;
    user.password = await bcrypt.hash(passwordDto.password, saltOrRounds);
    if (user.save()) {
      return "Password Update Succiessfully";
    }
    throw new BadRequestException("Error in Password Update");
  };

  public async logOtpRequest(data: any) {
    return await this.otpLogModel.findOneAndUpdate({ mobile: data.mobile },
      { $set: { ...data, createdAt: new Date() } },
      { new: true, useFindAndModify: true, upsert: true }
    )
      .then((customer) => {
        return customer;
      });
  };

  public async newOtpRequest(mobileDto: MobileRequestDto) {
    try {
      const isReviewMobile = mobileDto.mobile === PLAY_REVIEW_MOBILE;
      var otp = isReviewMobile ? PLAY_REVIEW_OTP : Math.floor(1000 + Math.random() * 9000);
      var data = { mobile: mobileDto.mobile, otp: otp }
      if (!isReviewMobile) await SendOTPMessage(data)
      await this.logOtpRequest(data)
      return await this.customerModel.findOneAndUpdate({ mobile: mobileDto.mobile },
        { $set: { otp: otp } },
        { new: true, useFindAndModify: false }
      )
        .then((customer) => {
          if (!customer) return { otp: otp, userExist: false };
          return { otp: otp, userExist: true };
        });
    } catch (err) {
      throw new BadRequestException(err);
    }
  };

  public async resendOtpRequest(mobileDto: MobileRequestDto) {
    try {
      const isReviewMobile = mobileDto.mobile === PLAY_REVIEW_MOBILE;
      const sentOtp = await this.otpLogModel.findOne({ mobile: mobileDto.mobile }).sort({ createdAt: -1 }).select('otp');
      var otp = isReviewMobile ? PLAY_REVIEW_OTP : (!sentOtp) ? Math.floor(1000 + Math.random() * 9000) : sentOtp.otp
      var data = { mobile: mobileDto.mobile, otp: otp }
      if (!isReviewMobile) await SendOTPMessage(data)
      await this.logOtpRequest(data)
      return await this.customerModel.findOneAndUpdate({ mobile: mobileDto.mobile },
        { $set: { otp: otp } },
        { new: true, useFindAndModify: false }
      ).then((customer) => {
        if (!customer) return { otp: otp, userExist: false };
        return { otp: otp, userExist: true };
      });
    } catch (err) {
      throw new BadRequestException(err);
    }
  };

  public async customerSignup(signupDto: CustomerDto): Promise<LoginResponseDto> {
    try {
      const saltOrRounds = 10;
      if (signupDto.password) {
        signupDto.password = await bcrypt.hash(signupDto.password, saltOrRounds);
        signupDto.verified.setPassword = true
      }
      const refno = await this.getNewRefNoCustomer()
      if (signupDto.createdBy) {
        const createdby = await this.userModel.findOne({ mobile: signupDto.createdBy }).select('_id').exec()
        signupDto.createdBy = createdby._id
      }
      else {
        signupDto.loginAt = new Date();
        signupDto.deviceInfo = { deviceToken: signupDto.deviceToken, deviceType: signupDto.deviceType };
      }
      const user = await this.customerModel.findOne({ mobile: signupDto.mobile }).select('_id mobile').exec();
      if (!user) {
        const customer = new this.customerModel({
          ...signupDto,
          refno: refno,
          createdAt: new Date(),
        });
        if (customer.save()) {
          delete customer["password"];
          const payload: CustomerJwtTokenInterface = (({
            password,
            parentid,
            kycInfo,
            userAssign,
            surveyData,
            createdAt,
            active,
            loginAt,
            ...o
          }) => o)(JSON.parse(JSON.stringify(customer)));
          const token = await jwt.sign(payload, process.env.JWT_SECRET, {
            expiresIn: process.env.JWT_EXPIRED_TIME,
          });
          var { points } = await this.welcomePointsSetting();
          if (points.welcome && signupDto.customerType == "Mechanic") {
            await this.welcomeTransactionsPoints(customer, points.welcome);
            // await PushNotification(`${signupDto.deviceToken}`, ` 50 Welcome Points  💸 💸`, `${signupDto.firmName}, you have successfully earned 50 welcome points in Gajra Gro + Loyalty`, "History");
          }
          await PushNotification(`${signupDto.deviceToken}`, ` Sign up Successful 💯`, `${signupDto.firmName}, your sign up is successful in Gajra Gro + Loyalty.`, "Dashboard");

          await this.signupFromGajraMlp(customer)
          return new LoginResponseDto({
            ...payload,
            token: token,
          });
        } else {
          throw new BadRequestException("Error in Create Customer");
        }
      }
      else {
        throw new BadRequestException("Customer Already Exist");
      }
    } catch (err) {
      console.log('err', err);

      throw new BadRequestException(err);
    }
  };

  public async logoutCustomer(req: Request) {
    const authInfo = await destroyCustomerToken(req.headers);
    if (!authInfo) {
      throw new BadRequestException("User Not found");
    } else {
      return "Logout Succiessfully";
    }
  };

  async getUserInfo(id: string): Promise<GetCustomerInfoDto> {
    try {
      const data = await this.customerModel
        .aggregate([
          { $match: { _id: ObjectId(id) } },
          {
            $lookup: {
              from: "users",
              localField: "userAssign.userid",
              foreignField: "_id",
              pipeline: [
                { $project: { _id: 1, firstName: 1, lastName: 1, mobile: 1 } },
              ],
              as: "userInfo",
            },
          },
          {
            $unwind: { path: "$surveyData", preserveNullAndEmptyArrays: true },
          },
          {
            $project: {
              _id: 1,
              firmName: { $ifNull: ["$firmName", ""] },
              contactPerson: { $ifNull: ["$contactPerson", ""] },
              phonecode: { $ifNull: ["$phonecode", ""] },
              mobile: { $ifNull: ["$mobile", null] },
              email: { $ifNull: ["$email", ""] },
              customerType: { $ifNull: ["$customerType", ""] },
              avatar: { $ifNull: ["$avatar", ""] },
              // address: {
              //   $concat: [
              //     { $ifNull: ["$address.address", ""] },
              //     ", ",
              //     { $ifNull: ["$address.city", ""] },
              //     ", ",
              //     { $ifNull: ["$address.state", ""] },
              //     ", ",
              //     { $ifNull: ["$address.postalCode", ""] },
              //   ],
              // },

              address: {
                $cond: {
                  if: { $eq: ["$address", {}] },
                  then: "",
                  else: {
                    $concat: [
                      { $cond: { if: { $or: [{ $ne: ["$address.address", null] }, { $ne: ["$address.address", ""] }] }, then: ", ", else: "$address.address" } },
                      { $cond: { if: { $or: [{ $ne: ["$address.city", null] }, { $ne: ["$address.city", ""] }] }, then: ", ", else: "$address.city" } },
                      { $cond: { if: { $or: [{ $ne: ["$address.state", null] }, { $ne: ["$address.state", ""] }] }, then: ", ", else: "$address.state" } },
                      { $cond: { if: { $or: [{ $ne: ["$address.postalCode", null] }, { $ne: ["$address.postalCode", ""] }] }, then: ", ", else: "$address.postalCode" } },


                    ]
                  }
                }
              },
              shopimage: { $ifNull: ["$shopimage", ""] },
              userInfo: { $ifNull: ["$userInfo", []] },
              active: { $ifNull: ["$active", false] },
              createdAt: { $ifNull: ["$createdAt", false] },
              loyaltyCategory: { $ifNull: ["$loyaltyCategory", null] },
            },
          },
          { $limit: 1 },
        ])
        .exec();
      if (!data) {
        throw new BadRequestException("Data Not Found");
      }
      // Mobile app: mechanic category and what is needed for the next one
      if (data[0] && /^mechanic$/i.test(data[0].customerType || "")) {
        data[0].loyaltyGuide = nextCategoryGuide(data[0].loyaltyCategory);
      } else if (data[0]) {
        delete data[0].loyaltyCategory;
      }
      return new GetCustomerInfoDto(data[0]);
    } catch (e) {
      throw new InternalServerErrorException(
        "error while getting customer details" + e
      );
    }
  };

  async getCustomerAddress(id: string): Promise<any> {
    try {
      const data = await this.customerModel
        .aggregate([
          { $match: { _id: ObjectId(id) } },
          {
            $project: {
              _id: 1,
              postalCode: { $ifNull: ["$address.postalCode", ""] },
              address: { $ifNull: ["$address.address", ""] },
              city: { $ifNull: ["$address.city", ""] },
              state: { $ifNull: ["$address.state", ""] },
              country: { $ifNull: ["$address.country", ""] },
              coordinates: { $ifNull: ["$location.coordinates", []] },
            },
          },
          { $limit: 1 },
        ])
        .exec();
      if (!data) {
        throw new BadRequestException("Data Not Found");
      }
      return new GetCustomerInfoDto(data[0]);
    } catch (e) {
      throw new InternalServerErrorException(
        "error while getting customer details" + e
      );
    }
  };

  public async updateAddress(addressDto: AddressDTO, customerid): Promise<any> {
    try {
      const customer = await this.customerModel
        .findOneAndUpdate(
          { _id: ObjectId(customerid) },
          {
            $set: {
              address: {
                postalCode: addressDto.postalCode,
                address: addressDto.address,
                city: addressDto.city,
                state: addressDto.state,
                country: addressDto.country,
              },
              location: { coordinates: addressDto.coordinates },
            },
          },
          { new: true, upsert: true, setDefaultsOnInsert: false }
        )
        .lean();

      await this.signupFromGajraMlp(customer);
      return customer;
    } catch (err) {
      throw new BadRequestException(err);
    }
  };

  public async createCustomer(createCustomerDto: CreateCustomerDto, req: Request) {
    const authInfo = await getAuthUserInfo(req.headers);
    if (createCustomerDto.password) {
      createCustomerDto.password = await bcrypt.hash(
        createCustomerDto.password,
        10
      );
    } else {
      delete createCustomerDto["password"];
    }
    await this.resolveParentCustomer(createCustomerDto);
    const refno = await this.getNewRefNoCustomer()
    const customer = new this.customerModel({
      ...createCustomerDto,
      refno: refno,
      createdBy: authInfo._id,
      firstTimeLogin: true
    });
    if (customer.save()) {
      var { points } = await this.welcomePointsSetting();
      if (points.welcome) {
        await this.welcomeTransactionsPoints(customer, points.welcome);
      }
      await this.signupFromGajraMlp(customer)
      return new GetCustomerInfoDto(customer);
    }
    throw new BadRequestException("Error in Create Customer");
  };

  // KYC is checked only for customers who can redeem: at least one QR scan (any points; there is no
  // minimum to redeem any more). Cached briefly because it groups every credit transaction.
  // ids are kept highest credit points first, with their points alongside, so a KYC status list can be
  // ordered by points.
  private redeemEligibleCache: { at: number; ids: any[]; points: number[] } | null = null;
  private async redeemEligibleCustomerIds(): Promise<any[]> {
    return (await this.redeemEligibleCustomers()).ids;
  }
  private async redeemEligibleCustomers(): Promise<{ ids: any[]; points: number[] }> {
    if (this.redeemEligibleCache && Date.now() - this.redeemEligibleCache.at < 5 * 60 * 1000) {
      return this.redeemEligibleCache;
    }
    const rows = await this.transactionModel
      .aggregate([
        { $match: { transactionType: "Cr" } },
        {
          $group: {
            _id: "$customerid",
            points: { $sum: { $convert: { input: "$points", to: "double", onError: 0, onNull: 0 } } },
            scans: { $sum: { $cond: [{ $ne: [{ $ifNull: ["$coupon", ""] }, ""] }, 1, 0] } },
          },
        },
        { $match: { points: { $gt: 0 }, scans: { $gt: 0 } } },
        { $sort: { points: -1 } },
        { $project: { _id: 1, points: 1 } },
      ])
      .allowDiskUse(true)
      .exec();
    this.redeemEligibleCache = {
      at: Date.now(),
      ids: rows.map((row) => row._id),
      points: rows.map((row) => Math.round(row.points)),
    };
    return this.redeemEligibleCache;
  }

  // Filters shared by the customer list and the KYC counts in the filter drawer
  private buildCustomerListFilter(paginationDto: FilterPaginationCustomerDto) {
      let locationFilter: any = {};
      let customerTypeCond: any = {};
      let searchPincodeFilter: any = {};
      if (paginationDto.postalCode?.length) {
        locationFilter["address.postalCode"] = { $in: paginationDto.postalCode };
      }

      if (paginationDto.state?.length) {
        locationFilter["address.state"] = { $in: paginationDto.state };
      }

      if (paginationDto.city?.length) {
        locationFilter["address.city"] = { $in: paginationDto.city };
      }

      if (paginationDto.searchByPincode) {
        searchPincodeFilter["address.postalCode"] = {
          $regex: `^${paginationDto.searchByPincode}`,
          $options: "i",
        };
      }
      if (paginationDto.customerType?.length) {
        customerTypeCond = { customerType: { $in: paginationDto.customerType } };
      }
      // mechanic loyalty category: Platinum / Gold / Silver / Bronze, "None" = no scan in the period
      let loyaltyCategoryCond: any = {};
      if (Array.isArray(paginationDto.loyaltyCategory) && paginationDto.loyaltyCategory.length) {
        const named = paginationDto.loyaltyCategory.filter((c) => MECHANIC_CATEGORIES.includes(c));
        const or: any[] = named.length ? [{ "loyaltyCategory.category": { $in: named } }] : [];
        if (paginationDto.loyaltyCategory.includes("None")) {
          or.push({ customerType: /^mechanic$/i, "loyaltyCategory.category": null });
        }
        loyaltyCategoryCond = or.length ? { $or: or } : {};
      }
      // a rejected document keeps its images, so "not rejected" is checked by the kycRejected mark
      let pendingCondition = {
        $and: [
          { "kycInfo.aadharFrontImage": { $ne: "" } },
          { "kycInfo.aadharBackImage": { $ne: "" } },
          { "verified.aadharVerified": false },
          { "kycRejected.aadhar.at": { $exists: false } },
          {
            $or: [
              {
                $and: [
                  { "kycInfo.passbookImage": { $ne: "" } },
                  { "verified.bankVerified": false },
                  { "kycRejected.bank.at": { $exists: false } }
                ]
              },
              {
                $and: [
                  { "kycInfo.upiImage": { $ne: "" } },
                  { "verified.upiVerified": false },
                  { "kycRejected.upi.at": { $exists: false } }
                ]
              }
            ]
          }
        ]
      }

      // a KYC document rejected (CRM or SFA app) and not uploaded again / verified since. A document that was
      // never uploaded is not "rejected" (it is missing), so it does not count here.
      // kycRejected.<doc> marks rejections from now on. Older ones (since 18 Nov 2026) left kycChecked.<doc> set to
      // null with the image cleared: a never uploaded document has no kycChecked.<doc> at all, and a new upload
      // or an un-check keeps an image, so null + no image means rejected. Rejections before that left no trace.
      // images a rejection clears, per document (all of them must be empty)
      const rejectedImage: Record<string, string[]> = {
        gstin: ['gstinImage'], pan: ['panImage'], aadhar: ['aadharFrontImage', 'aadharBackImage'],
        other: ['otherFrontImage', 'otherBackImage'], bank: ['passbookImage'], upi: ['upiImage'],
      };
      const rejectedOr: any[] = [];
      Object.keys(rejectedImage).forEach((doc) => {
        rejectedOr.push({
          [`kycRejected.${doc}.at`]: { $exists: true },
          [`verified.${doc}Verified`]: { $ne: true },
        });
        const old: any = {
          [`kycChecked.${doc}`]: { $type: 'null' },
          [`verified.${doc}Verified`]: { $ne: true },
        };
        rejectedImage[doc].forEach((image) => { old[`kycInfo.${image}`] = { $in: ['', null] }; });
        rejectedOr.push(old);
      });
      let rejectedCondition = { $or: rejectedOr };

      let incompleteCondition = {
        $and: [
          { verified: { $exists: false } },

          {
            $or: [
              { "kycInfo.aadharFrontImage": "" },
              { "kycInfo.aadharBackImage": "" },
              { "kycInfo.aadharNo": "" },
              {
                $or: [
                  { "kycInfo.passbookImage": "" },
                  { "kycInfo.upiImage": "" },
                ]
              },
            ]
          }

        ]
      };
      // a document checked by the sales team and not verified (approved) by the admin yet;
      // a rejected document clears its check, so it leaves this list too
      let checkedCondition = {
        $or: ['gstin', 'pan', 'aadhar', 'other', 'bank', 'upi'].map((doc) => ({
          [`kycChecked.${doc}.checked`]: true,
          [`verified.${doc}Verified`]: { $ne: true },
        })),
      };
      // Approved: Aadhaar verified, and the bank passbook or the UPI verified (either one is enough).
      // customer fields first, bank / UPI fields after, so the bank join can run on fewer customers
      const approvedCustomerPart = [
        { "kycInfo.aadharFrontImage": { $ne: "" } },
        { "kycInfo.aadharBackImage": { $ne: "" } },
        { "verified.aadharVerified": true },
        {
          $or: [
            { "kycInfo.passbookImage": { $ne: "" }, "verified.bankVerified": true },
            { "kycInfo.upiImage": { $ne: "" }, "verified.upiVerified": true },
          ]
        },
      ];
      let approvedCondition = {
        $and: [
          ...approvedCustomerPart,
          {
            $or: [
              {
                "kycInfo.passbookImage": { $ne: "" },
                "verified.bankVerified": true,
                "bankInfos.bankInfo.accountNo": { $nin: ["", null] },
              },
              {
                "kycInfo.upiImage": { $ne: "" },
                "verified.upiVerified": true,
                "bankInfos.upiInfo.upiNumber": { $nin: ["", null] },
              },
            ]
          },
        ]
      }

      // some KYC document is verified (approved) by the admin, but the customer is not Approved yet:
      // Aadhaar, or both the bank passbook and the UPI, are still not verified
      let partialCondition = {
        $and: [
          {
            $or: ['gstin', 'pan', 'aadhar', 'other', 'bank', 'upi'].map((doc) => ({
              [`verified.${doc}Verified`]: true,
            })),
          },
          {
            $or: [
              { "verified.aadharVerified": { $ne: true } },
              { "verified.bankVerified": { $ne: true }, "verified.upiVerified": { $ne: true } },
            ],
          },
        ],
      };

      if (paginationDto.customerType.length === 1) {
        const customerType = paginationDto.customerType[0];
        if (customerType === "Mechanic" || customerType === "Retailer") {
          customerTypeCond = { customerType };
        }
      }

      const bankInfoStages: any[] = [
        {
          $lookup: {
            from: "settingcustomers",
            localField: "_id",
            foreignField: "customerid",
            pipeline: [
              { $project: { _id: 1, bankInfo: 1, upiInfo: 1 } },
            ],
            as: "bankInfos",
          },
        },
        { $unwind: { path: "$bankInfos", preserveNullAndEmptyArrays: true }, },
      ];
      return {
        bankInfoStages,
        kycConditions: { Pending: pendingCondition, Checked: checkedCondition, Rejected: rejectedCondition, Incomplete: incompleteCondition, PartiallyApproved: partialCondition, Approved: approvedCondition },
        approvedCustomerPart,
        // customer type and mechanic category go first, they are indexed
        firstMatch: { $and: [customerTypeCond, loyaltyCategoryCond] },
        // everything else except KYC status
        filterMatch: {
          $and: [
            paginationDto.startDate ? { createdAt: { $gte: new Date(paginationDto.startDate) } } : {},
            paginationDto.endDate ? { createdAt: { $lt: new Date(paginationDto.endDate) } } : {},
            paginationDto.existing ? { createdBy: { $exists: true } } : {},
            paginationDto.self ? { createdBy: { $exists: false } } : {},
            Object.keys(locationFilter).length ? locationFilter : {},
            // paginationDto.status.length ? { status: { $in: paginationDto.status } } : {},
            paginationDto.userid ? { "userAssign.userid": ObjectId(paginationDto.userid) } : {},
            Object.keys(searchPincodeFilter).length
            ? searchPincodeFilter
            : {},
          ],
          ...this.customerSearchCond(paginationDto.search),
        },
      };
  }

  // Search box: a full mobile number is matched exactly (index, one customer), a shorter number
  // matches part of the mobile or an exact ref no, text matches firm / contact name.
  private customerSearchCond(search?: string): any {
    const text = (search || "").trim();
    if (!text) return {};
    const digits = text.replace(/[\s\-()]/g, "").replace(/^\+/, "");
    if (/^\d+$/.test(digits)) {
      // "+91 98988 88844", "098988 88844" and "9898888844" are the same number
      const mobile = digits.length > 10 ? digits.slice(-10) : digits;
      if (mobile.length === 10) {
        return { mobile: { $in: [mobile, `+91${mobile}`, `91${mobile}`, `0${mobile}`] } };
      }
      return {
        $or: [
          { mobile: { $regex: mobile } },
          ...(digits.length <= 9 ? [{ refno: Number(digits) }] : []),
        ],
      };
    }
    const pattern = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return {
      $or: [
        { firmName: { $regex: pattern, $options: "i" } },
        { contactPerson: { $regex: pattern, $options: "i" } },
        { mobile: { $regex: pattern, $options: "i" } },
      ],
    };
  }

  async getAllCustomer(paginationDto: FilterPaginationCustomerDto): Promise<any> {
    try {
      const currentPage = paginationDto.currentPage || 1
      const recordPerPage = paginationDto.recordPerPage || 10
      let condition: any = {}
      const { bankInfoStages, kycConditions, firstMatch, filterMatch } = this.buildCustomerListFilter(paginationDto);
      let conditions = [];
      if (paginationDto.condition.includes("All")) {
        conditions.push({});
      } else {
        if (paginationDto.condition.includes("Pending")) {
          conditions.push(kycConditions.Pending);
        }
        if (paginationDto.condition.includes("Checked")) {
          conditions.push(kycConditions.Checked);
        }
        if (paginationDto.condition.includes("Rejected")) {
          conditions.push(kycConditions.Rejected);
        }
        if (paginationDto.condition.includes("Incomplete")) {
          conditions.push(kycConditions.Incomplete);
        }
        if (paginationDto.condition.includes("Partially Approved")) {
          conditions.push(kycConditions.PartiallyApproved);
        }
        if (paginationDto.condition.includes("Approved")) {
          conditions.push(kycConditions.Approved);
        }
      }
      if (conditions.length > 0) {
        condition = { $or: conditions };
      }
      // Only the "Approved" filter looks at bank details, so only then the join runs before
      // the match; every other join runs on the one page that is returned, not on every customer.
      const filterOnBankInfo = conditions.includes(kycConditions.Approved);
      // a KYC status filter lists only customers who can redeem, like the counts next to it
      const eligible = conditions.length ? await this.redeemEligibleCustomers() : null;
      const eligibleCond = eligible ? { _id: { $in: eligible.ids } } : {};
      // a KYC status list shows the customers with the most credit points first
      // _id breaks ties: customers without a refno would otherwise change order between pages
      const sortStages: any[] = eligible
        ? [
          { $addFields: { kycPointsRank: { $indexOfArray: [eligible.ids, "$_id"] } } },
          { $sort: { kycPointsRank: 1, refno: -1, _id: -1 } },
        ]
        : [{ $sort: { refno: -1, _id: -1 } }];
      const data = await this.customerModel
        .aggregate([
          { $match: { $and: [firstMatch, eligibleCond] } },
          ...(filterOnBankInfo ? bankInfoStages : []),
          { $match: { ...filterMatch, $and: [...filterMatch.$and, paginationDto.condition ? condition : {}] } },
          ...sortStages,
          {
            $facet: {
              paginate: [
                { $count: "totalDocs" },
                { $addFields: { recordPerPage: recordPerPage, currentPage: currentPage } }
              ],
              docs: [
                { $skip: (currentPage - 1) * recordPerPage },
                { $limit: recordPerPage },
                ...(filterOnBankInfo ? [] : bankInfoStages),
                {
                  $lookup: {
                    from: "remarks",
                    localField: "remarkid",
                    foreignField: "_id",
                    pipeline: [
                      { $project: { _id: 1, remark: 1, } },
                    ],
                    as: "remarkInfos",
                  },
                },
                { $unwind: { path: "$remarkInfos", preserveNullAndEmptyArrays: true }, },
                {
                  $lookup: {
                    from: "users",
                    localField: "createdBy",
                    foreignField: "_id",
                    pipeline: [
                      { $project: { _id: 1, firstName: 1, lastName: 1, mobile: 1 } },
                    ],
                    as: "userInfo",
                  },
                },
                {
                  $lookup: {
                    from: "users",
                    localField: "userAssign.userid",
                    foreignField: "_id",
                    pipeline: [
                      { $project: { _id: 1, firstName: 1, lastName: 1, mobile: 1 } },
                    ],
                    as: "reportingInfo",
                  },
                },
                {
                  $lookup: {
                    from: "customers",
                    localField: "parentid",
                    foreignField: "_id",
                    pipeline: [
                      { $project: { _id: 1, firmName: 1, contactPerson: 1, mobile: 1 } },
                    ],
                    as: "parentInfo",
                  },
                },
                { $unwind: { path: "$userInfo", preserveNullAndEmptyArrays: true }, },
                { $unwind: { path: "$reportingInfo", preserveNullAndEmptyArrays: true }, },
                {
                  $project: {
                    createdAt: { $dateToString: { format: "%Y-%m-%d %H:%M", date: "$createdAt" } },
                    _id: 1,
                    createdBy: {
                      $concat: [
                        { $ifNull: ["$userInfo.firstName", "Self"] },
                        " ",
                        { $ifNull: ["$userInfo.lastName", ""] }
                      ]
                    },

                    assignUser: {
                      $concat: [
                        { $ifNull: ["$reportingInfo.firstName", ""] },
                        " ",
                        { $ifNull: ["$reportingInfo.lastName", ""] }
                      ]
                    },
                    customerType: { $ifNull: ["$customerType", ""] },
                    parentCustomer: {
                      $ifNull: [
                        { $arrayElemAt: ["$parentInfo.firmName", 0] },
                        { $ifNull: [{ $arrayElemAt: ["$parentInfo.contactPerson", 0] }, { $ifNull: ["$parentName", ""] }] },
                      ],
                    },
                    remark: { $ifNull: ["$remarkInfos.remark", ""] },
                    remarkid: { $ifNull: ["$remarkInfos.id", ""] },
                    firmName: { $ifNull: ["$firmName", ""] },
                    contactPerson: { $ifNull: ["$contactPerson", ""] },
                    refno: { $ifNull: ["$refno", 0] },
                    address: { $ifNull: ["$address.address", ""] },
                    postalCode: { $ifNull: ["$address.postalCode", ""] },
                    city: { $ifNull: ["$address.city", ""] },
                    state: { $ifNull: ["$address.state", ""] },
                    mobile: { $ifNull: ["$mobile", null] },
                    email: { $ifNull: ["$email", ""] },
                    avatar: { $ifNull: ["$avatar", ""] },
                    location: { $ifNull: ["$location", {}] },
                    phone: { $ifNull: ["$phone", ""] },
                    grade: { $ifNull: ["$grade", ""] },
                    // flat, so the CRM Excel export gets plain columns
                    mechanicCategory: { $ifNull: ["$loyaltyCategory.category", ""] },
                    mechanicLevelCode: { $ifNull: ["$loyaltyCategory.levelCode", ""] },
                    mechanicCategoryPoints: { $ifNull: ["$loyaltyCategory.points", ""] },
                    // total credit points, only on a KYC status list
                    totalPoints: eligible ? { $arrayElemAt: [eligible.points, "$kycPointsRank"] } : { $literal: "" },
                    mechanicCategoryPeriod: { $ifNull: ["$loyaltyCategory.period", ""] },
                    status: { $ifNull: ["$status", ""] },
                    active: { $ifNull: ["$active", false] },
                    loginAt: { $ifNull: ["$loginAt", ""] },
                    accountNo: { $ifNull: ["$bankInfos.bankInfo.accountNo", ""] },
                    bankVee: { $ifNull: ["$bankInfos.bankInfo.verified", ""] },
                    BankName: { $ifNull: ["$bankInfos.bankInfo.bankName", ""] },
                    AccountHolderName: { $ifNull: ["$bankInfos.bankInfo.holderName", ""] },
                    UPIId: { $ifNull: ["$bankInfos.upiInfo.upiNumber", ""] },
                    AdharNumber: { $ifNull: ["$kycInfo.aadharNo", ""] },
                    PanNo: { $ifNull: ["$kycInfo.panNo", ""] },
                    IFSCCode: { $ifNull: ["$bankInfos.bankInfo.ifsc", ""] },
                    kycInfo: { $ifNull: ["$kycInfo", {}] },
                    verified: { $ifNull: ["$verified", {}] },
                  },
                },
              ]
            }
          }
        ])
        .exec();
      if (!data) {
        throw new BadRequestException("Data Not Found");
      }
      return new GetAllCustomerDto(data[0]);
    } catch (e) {
      throw new InternalServerErrorException(
        "error while getting customer details" + e
      );
    }
  };

  // Customers per KYC status under every other filter of the list, for the filter drawer
  async getKycStatusCounts(paginationDto: FilterPaginationCustomerDto): Promise<any> {
    try {
      const { bankInfoStages, kycConditions, approvedCustomerPart, firstMatch, filterMatch } =
        this.buildCustomerListFilter(paginationDto);
      const count = [{ $count: "total" }];
      const eligibleIds = await this.redeemEligibleCustomerIds();
      const data = await this.customerModel
        .aggregate([
          { $match: { $and: [firstMatch, { _id: { $in: eligibleIds } }] } },
          { $match: filterMatch },
          {
            $facet: {
              All: count,
              Pending: [{ $match: kycConditions.Pending }, ...count],
              Checked: [{ $match: kycConditions.Checked }, ...count],
              Rejected: [{ $match: kycConditions.Rejected }, ...count],
              Incomplete: [{ $match: kycConditions.Incomplete }, ...count],
              "Partially Approved": [{ $match: kycConditions.PartiallyApproved }, ...count],
              // bank details are joined only for customers already verified on the customer side
              Approved: [
                { $match: { $and: approvedCustomerPart } },
                ...bankInfoStages,
                { $match: kycConditions.Approved },
                ...count,
              ],
            },
          },
        ])
        .exec();
      const facets = data?.[0] || {};
      return Object.keys(facets).reduce((acc: any, key) => {
        acc[key] = facets[key]?.[0]?.total || 0;
        return acc;
      }, {});
    } catch (e) {
      throw new InternalServerErrorException(
        "error while counting customers by KYC status" + e
      );
    }
  };

  async getCustomerInfo(id: string): Promise<GetCustomerInfoDto> {
    try {
      const data = await this.customerModel
        .aggregate([
          { $match: { _id: ObjectId(id) } },
          {
            $lookup: {
              from: "users",
              localField: "userAssign.userid",
              foreignField: "_id",
              pipeline: [
                { $project: { _id: 1, firstName: 1, lastName: 1, mobile: 1 } },
              ],
              as: "userAssignInfo",
            },
          },
          {
            $lookup: {
              from: "users",
              localField: "userAssign.reporting",
              foreignField: "_id",
              pipeline: [
                { $project: { _id: 1, firstName: 1, lastName: 1, mobile: 1 } },
              ],
              as: "reportingInfo",
            },
          },
          {
            $lookup: {
              from: "users",
              localField: "createdBy",
              foreignField: "_id",
              pipeline: [
                { $project: { _id: 1, firstName: 1, lastName: 1, mobile: 1 } },
              ],
              as: "createdInfo",
            },
          },
          {
            $lookup: {
              from: "settingcustomers",
              localField: "_id",
              foreignField: "customerid",
              pipeline: [
                { $project: { _id: 1, bankInfo: 1, upiInfo: 1 } },
              ],
              as: "settingCustomerInfo",
            },
          },
          {
            $lookup: {
              from: "redemptions",
              localField: "_id",
              foreignField: "customerid",
              pipeline: [
                {
                  $match: {
                    "status": { $ne: "Rejected" }
                  }
                },
                { $project: { _id: 1, points: 1 } },
              ],
              as: "redemptionInfo",
            },
          },
          {
            $lookup: {
              from: "redemptions",
              localField: "_id",
              foreignField: "customerid",
              pipeline: [
                {
                  $match: {
                    "status": "Rejected"
                  }
                },
                { $project: { _id: 1, points: 1 } },
              ],
              as: "redemptionRejectedInfo",
            },
          },
          {
            $lookup: {
              from: "transactions",
              localField: "_id",
              foreignField: "customerid",
              pipeline: [
                {
                  $match: {
                    "transactionType": "Cr"
                  }
                },
                {
                  $project: {
                    _id: 1,
                    points: 1
                  }
                }
              ],
              as: "transactionInfo"
            }
          },


          {
            $lookup: {
              from: "remarks",
              localField: "remarkid",
              foreignField: "_id",
              pipeline: [
                { $project: { _id: 1, remark: 1, } },
              ],
              as: "remarkInfos",
            },
          },
          {
            $lookup: {
              from: "customers",
              localField: "parentid",
              foreignField: "_id",
              pipeline: [
                { $project: { _id: 1, firmName: 1, contactPerson: 1, mobile: 1 } },
              ],
              as: "parentInfo",
            },
          },
          { $unwind: { path: "$remarkInfos", preserveNullAndEmptyArrays: true }, },
          { $unwind: { path: "$createdInfo", preserveNullAndEmptyArrays: true }, },
          { $unwind: { path: "$userAssignInfo", preserveNullAndEmptyArrays: true }, },
          { $unwind: { path: "$reportingInfo", preserveNullAndEmptyArrays: true }, },
          { $unwind: { path: "$settingCustomerInfo", preserveNullAndEmptyArrays: true }, },
          { $unwind: { path: "$redemptionRejectedInfo", preserveNullAndEmptyArrays: true }, },
          {
            $project: {
              _id: 1,
              firmName: { $ifNull: ["$firmName", ""] },
              contactPerson: { $ifNull: ["$contactPerson", ""] },
              buyerName: { $ifNull: ["$buyerName", ""] },
              parentid: { $ifNull: [{ $arrayElemAt: ["$parentInfo._id", 0] }, ""] },
              parentName: { $ifNull: ["$parentName", ""] },
              parentLabel: {
                $ifNull: [
                  { $arrayElemAt: ["$parentInfo.firmName", 0] },
                  { $ifNull: [{ $arrayElemAt: ["$parentInfo.contactPerson", 0] }, ""] },
                ],
              },
              customerType: { $ifNull: ["$customerType", ""] },
              sfaCustomerId: { $ifNull: ["$sfaCustomerId", ""] },
              phoneCode: { $ifNull: ["$phoneCode", ""] },
              mobile: { $ifNull: ["$mobile", null] },
              email: { $ifNull: ["$email", ""] },
              avatar: { $ifNull: ["$avatar", ""] },
              deviceInfo: { $ifNull: ["$deviceInfo", {}] },
              location: { $ifNull: ["$location", {}] },
              address: { $ifNull: ["$address.address", ""] },
              postalCode: { $ifNull: ["$address.postalCode", ""] },
              city: { $ifNull: ["$address.city", ""] },
              state: { $ifNull: ["$address.state", ""] },
              notification: { $ifNull: ["$notification", {}] },
              phone: { $ifNull: ["$phone", ""] },
              visitingCard: { $ifNull: ["$visitingCard", ""] },
              shopimage: { $ifNull: ["$shopimage", ""] },
              grade: { $ifNull: ["$grade", "grade"] },
              loyaltyCategory: { $ifNull: ["$loyaltyCategory", null] },
              loyaltyCategoryHistory: { $ifNull: ["$loyaltyCategoryHistory", []] },
              status: { $ifNull: ["$status", ""] },
              userInfo: { $ifNull: ["$userAssignInfo", {}] },
              reportings: { $ifNull: ["$reportingInfo", {}] },
              gstinNo: { $ifNull: ["$kycInfo.gstinNo", ""] },
              gstinImage: { $ifNull: ["$kycInfo.gstinImage", ""] },
              gstinVerified: { $ifNull: ["$verified.gstinVerified", false] },
              panNo: { $ifNull: ["$kycInfo.panNo", ""] },
              panImage: { $ifNull: ["$kycInfo.panImage", ""] },
              panVerified: { $ifNull: ["$verified.panVerified", false] },
              aadharNo: { $ifNull: ["$kycInfo.aadharNo", ""] },
              aadharFrontImage: { $ifNull: ["$kycInfo.aadharFrontImage", ""] },
              aadharBackImage: { $ifNull: ["$kycInfo.aadharBackImage", ""] },
              aadharVerified: { $ifNull: ["$verified.aadharVerified", false] },
              otherNo: { $ifNull: ["$kycInfo.otherNo", ""] },
              otherName: { $ifNull: ["$kycInfo.otherName", ""] },
              otherFrontImage: { $ifNull: ["$kycInfo.otherFrontImage", ""] },
              otherBackImage: { $ifNull: ["$kycInfo.otherBackImage", ""] },
              otherVerified: { $ifNull: ["$verified.otherVerified", false] },
              passbookImage: { $ifNull: ["$kycInfo.passbookImage", ""] },
              bankVerified: { $ifNull: ["$verified.bankVerified", false] },
              upiVerified: { $ifNull: ["$verified.upiVerified", false] },
              accountNo: { $ifNull: ["$settingCustomerInfo.bankInfo.accountNo", ""] },
              holderName: { $ifNull: ["$settingCustomerInfo.bankInfo.holderName", ""] },
              bankName: { $ifNull: ["$settingCustomerInfo.bankInfo.bankName", ""] },
              verified: { $ifNull: ["$settingCustomerInfo.bankInfo.verified", false] },
              ifsc: { $ifNull: ["$settingCustomerInfo.bankInfo.ifsc", ""] },
              upiNumber: { $ifNull: ["$settingCustomerInfo.upiInfo.upiNumber", ""] },
              upiImage: { $ifNull: ["$kycInfo.upiImage", ""] },
              kycChecked: { $ifNull: ["$kycChecked", {}] },
              // { <doc>: { at } } for a rejected document (its images are kept)
              kycRejected: { $ifNull: ["$kycRejected", {}] },
              active: { $ifNull: ["$active", false] },
              // Latest remark matching the current status (active -> last
              // "active" remark, inactive -> last "inactive" remark).
              statusRemark: {
                $arrayElemAt: [
                  {
                    $filter: {
                      input: { $ifNull: ["$statusRemarks", []] },
                      as: "r",
                      cond: { $eq: ["$$r.active", { $ifNull: ["$active", false] }] },
                    },
                  },
                  -1,
                ],
              },
              createdAt: { $ifNull: ["$createdAt", ''] },
              loginAt: { $ifNull: ["$loginAt", ""] },
              createdBy: {
                $concat: [
                  { $ifNull: ["$createdInfo.firstName", ""] },
                  " ",
                  { $ifNull: ["$createdInfo.lastName", ""] },
                ],
              },

              totalRedemption: {
                $ifNull: [
                  { $sum: "$redemptionInfo.points" },
                  0
                ]
              },
              totalTransaction: {
                $ifNull: [
                  { $sum: "$transactionInfo.points" },
                  0
                ]
              },
              totalRejectedPoint: {
                $ifNull: [
                  { $sum: "$redemptionRejectedInfo.points" },
                  0
                ]
              },


              balancePoint: {
                $ifNull: [
                  {
                    // $abs: {
                    $subtract: [
                      {
                        $ifNull: [
                          { $sum: "$transactionInfo.points" },
                          0
                        ]
                      },
                      {
                        $ifNull: [
                          { $sum: "$redemptionInfo.points" },
                          0
                        ]
                      }
                    ]
                    // }
                  },
                  0
                ]
              },
              remark: { $ifNull: ["$remarkInfos.remark", ""] },
              remarkid: { $ifNull: ["$remarkInfos.id", ""] },

            },
          },
          { $limit: 1 },
        ])
        .exec();
      if (!data) {
        throw new BadRequestException("Data Not Found");
      }
      return new GetCustomerInfoDto(data[0]);
    } catch (e) {
      throw new InternalServerErrorException(
        "error while getting customer details" + e
      );
    }
  };

  async updateCustomerInfo(id: string, updateCustomerDto: UpdateCustomerDto): Promise<Customer> {
    try {
      if (updateCustomerDto.password) {
        updateCustomerDto.password = await bcrypt.hash(
          updateCustomerDto.password,
          10
        );
      } else {
        delete updateCustomerDto["password"];
      }
      await this.resolveParentCustomer(updateCustomerDto, id);
      return await this.customerModel.findByIdAndUpdate(id, updateCustomerDto, {
        new: true,
        useFindAndModify: false,
      });
    } catch (e) {
      throw new InternalServerErrorException(
        "error while getting customer details" + e
      );
    }
  };

  async deleteCustomer(id: string): Promise<Customer> {
    try {
      await this.transactionModel.deleteMany({ customerid: ObjectId(id) })
      await this.settingCustomerModel.deleteMany({ customerid: ObjectId(id) })
      return await this.customerModel.findByIdAndDelete(id);
    } catch (e) {
      throw new InternalServerErrorException(
        "error while getting customer details" + e
      );
    }
  };

  async updateStatus(statusCustomerDto: StatusCustomerDto, authInfo: any = {}): Promise<Customer> {
    try {
      const customer = await this.customerModel.findByIdAndUpdate(
        statusCustomerDto.customerid,
        {
          $set: { active: statusCustomerDto.active },
          $push: {
            statusRemarks: {
              active: !!statusCustomerDto.active,
              remark: statusCustomerDto.remark,
              by: authInfo?._id ? ObjectId(authInfo._id) : undefined,
              byName: [authInfo?.firstName, authInfo?.lastName].filter(Boolean).join(" "),
              createdAt: new Date(),
            },
          },
        },
        { new: true, useFindAndModify: false }
      );
      await this.pushStatusToSfa(customer);
      return customer;
    } catch (e) {
      throw new InternalServerErrorException(
        "error while getting customer details" + e
      );
    }
  };

  async userAssign(assignUserDto: UserAssignToCustomerDto): Promise<any> {
    try {
      return await this.customerModel.findOneAndUpdate({ _id: ObjectId(assignUserDto.customerid) },
        { $set: { "userAssign.userid": ObjectId(assignUserDto.userid), "userAssign.reporting": ObjectId(assignUserDto.reporting) } },
        { new: true, useFindAndModify: false }
      )
        .then((customer) => {
          if (!customer) throw new BadRequestException("User Already Assigned");
          return customer;
        });
    } catch (e) {
      throw new InternalServerErrorException(e);
    }
  };

  async deleteAssignedUser(assignUserDto: UserAssignToCustomerDto): Promise<GetCustomerInfoDto> {
    try {
      return await this.customerModel.findByIdAndUpdate(assignUserDto.customerid,
        { $set: { "userAssign.userid": '' } },
        { new: true, useFindAndModify: false }
      );
    } catch (e) {
      throw new InternalServerErrorException("error while getting city details" + e);
    }
  };

  async addParentCustomer(
    parentAssignDto: ParentAssignToCustomerDto
  ): Promise<any> {
    try {
      return await this.customerModel
        .findOneAndUpdate(
          {
            _id: parentAssignDto.customerid,
            parentid: { $ne: parentAssignDto.parentid },
          },
          { $push: { parentid: parentAssignDto.parentid } },
          { new: true, useFindAndModify: false }
        )
        .then((customer) => {
          if (!customer)
            throw new BadRequestException("Customer Already Assined");
          return customer;
        });
    } catch (e) {
      throw new InternalServerErrorException(e);
    }
  };

  async deleteParentCustomer(
    parentAssignDto: ParentAssignToCustomerDto
  ): Promise<GetCustomerInfoDto> {
    try {
      return await this.customerModel.findByIdAndUpdate(
        parentAssignDto.customerid,
        { $pull: { parentid: { $in: parentAssignDto.parentid } } },
        { new: true, useFindAndModify: false }
      );
    } catch (e) {
      throw new InternalServerErrorException(
        "error while getting city details" + e
      );
    }
  };

  async getCustomerKycInfo(id: string): Promise<any> {
    try {
      const data = await this.customerModel
        .aggregate([
          { $match: { _id: ObjectId(id) } },
          // get setting customer
          {
            $lookup: {
              from: "settingcustomers",
              localField: "_id",
              foreignField: "customerid",
              pipeline: [
                { $project: { _id: 1, bankInfo: 1, upiInfo: 1 } },
              ],
              as: "settingCustomerInfo",
            },
          },
          {
            $project: {
              _id: 1,
              gstinNo: { $ifNull: ["$kycInfo.gstinNo", ""] },
              gstinImage: { $ifNull: ["$kycInfo.gstinImage", ""] },
              gstinVerified: { $ifNull: ["$verified.gstinVerified", false] },
              panNo: { $ifNull: ["$kycInfo.panNo", ""] },
              panImage: { $ifNull: ["$kycInfo.panImage", ""] },
              panVerified: { $ifNull: ["$verified.panVerified", false] },
              aadharNo: { $ifNull: ["$kycInfo.aadharNo", ""] },
              aadharFrontImage: { $ifNull: ["$kycInfo.aadharFrontImage", ""] },
              aadharBackImage: { $ifNull: ["$kycInfo.aadharBackImage", ""] },
              aadharVerified: { $ifNull: ["$verified.aadharVerified", false] },
              otherNo: { $ifNull: ["$kycInfo.otherNo", ""] },
              otherName: { $ifNull: ["$kycInfo.otherName", ""] },
              otherFrontImage: { $ifNull: ["$kycInfo.otherFrontImage", ""] },
              otherBackImage: { $ifNull: ["$kycInfo.otherBackImage", ""] },
              passbookImage: { $ifNull: ["$kycInfo.passbookImage", ""] },
              bankVerified: { $ifNull: ["$verified.bankVerified", false] },
              otherVerified: { $ifNull: ["$verified.otherVerified", false] },
              upiVerified: { $ifNull: ["$verified.upiVerified", false] },
              isUpiAvailable: { $ifNull: ["$settingCustomerInfo.upiInfo.upiNumber", false] },
              isPassBookAvailable: { $ifNull: ["$kycInfo.passbookImage", false] },
              // { <doc>: { at } } for a rejected document (its images are kept), so the app can ask for a new one
              kycRejected: { $ifNull: ["$kycRejected", {}] },
            },
          },
          { $limit: 1 },
        ])
        .exec();
      if (!data) {
        throw new BadRequestException("Data Not Found");
      }
      return new GetCustomerInfoDto(data[0]);
    } catch (e) {
      throw new InternalServerErrorException(
        "error while getting customer details" + e
      );
    }
  };

  public async updateKycInfo(customerKycDto: CustomerKycInfoDTO, customerid): Promise<any> {
    // try {
    //   return await this.customerModel.findOneAndUpdate({ _id: ObjectId(customerid) },
    //       {
    //         $set: {
    //           kycInfo: customerKycDto,
    //         },
    //       },
    //       { new: true, upsert: true, setDefaultsOnInsert: false }
    //     )
    //     .lean();
    // } catch (err) {
    //   throw new BadRequestException(err);
    // }
    try {
      const customerToUpdate = await this.customerModel.findById(ObjectId(customerid));
      if (!customerToUpdate) {
        throw new NotFoundException();
      }
      // Only a newly uploaded image replaces (and un-verifies) a document; a
      // side that wasn't re-uploaded keeps its stored image.
      if (customerKycDto.aadharFrontImage) {
        customerToUpdate.set({ "verified.aadharVerified": false, "kycChecked.aadhar": null, "kycRejected.aadhar": null, "kycInfo.aadharFrontImage": customerKycDto.aadharFrontImage });
      }
      if (customerKycDto.aadharBackImage) {
        customerToUpdate.set({ "verified.aadharVerified": false, "kycChecked.aadhar": null, "kycRejected.aadhar": null, "kycInfo.aadharBackImage": customerKycDto.aadharBackImage });
      }
      if (customerKycDto.gstinImage) {
        customerToUpdate.set({ "verified.gstinVerified": false, "kycChecked.gstin": null, "kycRejected.gstin": null, "kycInfo.gstinImage": customerKycDto.gstinImage });
      }
      if (customerKycDto.panImage) {
        customerToUpdate.set({ "verified.panVerified": false, "kycChecked.pan": null, "kycRejected.pan": null, "kycInfo.panImage": customerKycDto.panImage });
      }
      if (customerKycDto.otherFrontImage) {
        customerToUpdate.set({ "verified.otherVerified": false, "kycChecked.other": null, "kycRejected.other": null, "kycInfo.otherFrontImage": customerKycDto.otherFrontImage });
      }
      if (customerKycDto.otherBackImage) {
        customerToUpdate.set({ "verified.otherVerified": false, "kycChecked.other": null, "kycRejected.other": null, "kycInfo.otherBackImage": customerKycDto.otherBackImage });
      }
      if (customerKycDto.passbookImage) {
        customerToUpdate.set({ "verified.bankVerified": false, "kycChecked.bank": null, "kycRejected.bank": null, "kycInfo.passbookImage": customerKycDto.passbookImage });
      }
      if (customerKycDto.upiImage) {
        customerToUpdate.set({ "verified.upiVerified": false, "kycChecked.upi": null, "kycRejected.upi": null, "kycInfo.upiImage": customerKycDto.upiImage });
      }
      // Blank / missing numbers keep the stored value (clearing is done via Reject).
      for (const key of ['gstinNo', 'panNo', 'aadharNo', 'otherNo', 'otherName']) {
        const value = (customerKycDto as any)[key];
        if (typeof value === 'string' && value.trim() !== '' && value !== 'undefined' && value !== 'null') {
          customerToUpdate.set({ [`kycInfo.${key}`]: value.trim() });
        }
      }
      customerToUpdate.markModified('kycChecked');
      customerToUpdate.markModified('kycRejected');
      return await customerToUpdate.save();
    } catch (err) {
      throw new BadRequestException(err);
    }
  };

  public async updateCustomerPersonalInfo(
    customerDetailsDto: CustomerPersonalDetailsDto,
    customerid
  ): Promise<any> {
    try {
      const existingCustomer = await this.customerModel.findOne({ _id: ObjectId(customerid) });

      if (!existingCustomer) {
        throw new NotFoundException('Customer not found');
      }
      existingCustomer.firmName = customerDetailsDto.firmName ?? existingCustomer.firmName;
      existingCustomer.contactPerson = customerDetailsDto.contactPerson ?? existingCustomer.contactPerson;
      // Optional: an empty string clears it; not sending it keeps the old value.
      if (customerDetailsDto.buyerName !== undefined) {
        existingCustomer.buyerName = customerDetailsDto.buyerName;
      }
      existingCustomer.mobile = customerDetailsDto.mobile ?? existingCustomer.mobile;
      existingCustomer.email = customerDetailsDto.email ?? existingCustomer.email;
      existingCustomer.customerType = customerDetailsDto.customerType ?? existingCustomer.customerType;
      if (customerDetailsDto.address && customerDetailsDto.address.address) {
        existingCustomer.set({ 'address.address': customerDetailsDto.address.address ?? existingCustomer.address.address });
      }
      if (customerDetailsDto.address && customerDetailsDto.address.postalCode) {
        existingCustomer.set({ 'address.postalCode': customerDetailsDto.address.postalCode ?? existingCustomer.address.postalCode });
      }
      if (customerDetailsDto.address && customerDetailsDto.address.city) {
        existingCustomer.set({ 'address.city': customerDetailsDto.address.city ?? existingCustomer.address.city });
      }
      if (customerDetailsDto.address && customerDetailsDto.address.state) {
        existingCustomer.set({ 'address.state': customerDetailsDto.address.state ?? existingCustomer.address.state });
      }
      if (customerDetailsDto.address && customerDetailsDto.address.country) {
        existingCustomer.set({ 'address.country': customerDetailsDto.address.country ?? existingCustomer.address.country });
      }
      existingCustomer.avatar = customerDetailsDto.avatar ?? existingCustomer.avatar;
      existingCustomer.shopimage = customerDetailsDto.shopimage ?? existingCustomer.shopimage;
      if (customerDetailsDto.aadharFrontImage) {

        existingCustomer.set({ "verified.aadharVerified": false, "kycChecked.aadhar": null, "kycRejected.aadhar": null, "kycInfo.aadharFrontImage": customerDetailsDto.aadharFrontImage });
      }
      if (customerDetailsDto.aadharBackImage) {

        existingCustomer.set({ "verified.aadharVerified": false, "kycChecked.aadhar": null, "kycRejected.aadhar": null, "kycInfo.aadharBackImage": customerDetailsDto.aadharBackImage });
      }
      if (customerDetailsDto.gstinImage) {
        existingCustomer.set({ "verified.gstinVerified": false, "kycChecked.gstin": null, "kycRejected.gstin": null, "kycInfo.gstinImage": customerDetailsDto.gstinImage });
      }
      if (customerDetailsDto.panImage) {
        existingCustomer.set({ "verified.panVerified": false, "kycChecked.pan": null, "kycRejected.pan": null, "kycInfo.panImage": customerDetailsDto.panImage });
      }
      if (customerDetailsDto.otherBackImage || customerDetailsDto.otherFrontImage) {
        existingCustomer.set({ "verified.otherVerified": false, "kycChecked.other": null, "kycRejected.other": null, "kycInfo.otherFrontImage": customerDetailsDto.otherFrontImage, "kycInfo.otherBackImage": customerDetailsDto.otherBackImage });
      }
      if (customerDetailsDto.passbookImage) {
        existingCustomer.set({ "verified.bankVerified": false, "kycChecked.bank": null, "kycRejected.bank": null, "kycInfo.passbookImage": customerDetailsDto.passbookImage });
      }
      if (customerDetailsDto.gstinNo) {
        existingCustomer.set({ "kycInfo.gstinNo": customerDetailsDto.gstinNo });
      }
      if (customerDetailsDto.panNo) {
        existingCustomer.set({ "kycInfo.panNo": customerDetailsDto.panNo });
      }
      if (customerDetailsDto.aadharNo) {
        existingCustomer.set({ "kycInfo.aadharNo": customerDetailsDto.aadharNo });
      }
      if (customerDetailsDto.otherNo) {
        existingCustomer.set({ "kycInfo.otherNo": customerDetailsDto.otherNo });
      }
      if (customerDetailsDto.otherName) {
        existingCustomer.set({ "kycInfo.otherName": customerDetailsDto.otherName });
      }
      if (customerDetailsDto.upiImage) {
        existingCustomer.set({ "verified.upiVerified": false, "kycChecked.upi": null, "kycRejected.upi": null, "kycInfo.upiImage": customerDetailsDto.upiImage });
      }
      if (customerDetailsDto.upiNumber) {
        // add upi number in setting Customer
        const settingCustomer = await this.settingCustomerModel.findOne({ customerid: ObjectId(customerid) });
        if (settingCustomer) {
          const oldUpi = normalizeVpa((settingCustomer as any).upiInfo?.upiNumber);
          settingCustomer.set({ "upiInfo.upiNumber": customerDetailsDto.upiNumber });
          // Redemptions are paid to the verified UPI id, so a new UPI id has to be verified again
          // and the payout beneficiary of the old one is removed.
          if (normalizeVpa(customerDetailsDto.upiNumber) !== oldUpi) {
            settingCustomer.set({ "upiInfo.verified": false });
            existingCustomer.set({ "verified.upiVerified": false, "kycChecked.upi": null, "kycRejected.upi": null });
            const upiBeneficiaryId = existingCustomer.get('benifresiry.upiBeneficiaryId');
            if (upiBeneficiaryId) {
              await this.deleteBenifresiry(upiBeneficiaryId);
              existingCustomer.set({ "benifresiry.upiBeneficiaryId": "" });
            }
          }
          await settingCustomer.save();
        }
      }
      existingCustomer.markModified('kycChecked');
      existingCustomer.markModified('kycRejected');
      const updatedRecord = await existingCustomer.save();

      if (existingCustomer) {
        await PushNotification(`${existingCustomer.deviceInfo.deviceToken}`, "KYC Sent for verification  🧐", `${existingCustomer.firmName}, your KYC details have sent for verification in Gajra Gro + Loyalty .`, "Profile");
      }

      return updatedRecord;
      // return await this.customerModel
      //   .findOneAndUpdate({ _id: ObjectId(customerid) }, customerDetailsDto, {
      //     new: true,
      //     upsert: true,
      //     setDefaultsOnInsert: false,
      //   })
      //   .lean();
    } catch (err) {
      throw new BadRequestException(err);
    }
  };

  public async surveyUpdate(req: Request, surveyDataDto: CustomerSurveyDataDTO): Promise<any> {
    try {
      const authInfo = await getCustomerAuthInfo(req.headers);
      await this.customerModel.findByIdAndUpdate(
        authInfo._id,
        {
          $push: {
            surveyData: surveyDataDto.surveyData,
          },
        },
        { new: true, useFindAndModify: false }
      )
        .then(async (surveyData) => {
          return surveyData;
        })
        .catch((err) => {
          throw new BadRequestException(err);
        });
    } catch (err) {
      throw new BadRequestException("Invalid email or password.");
    }
  };

  public async updateBankInfo(req: Request, bankInfoDto: BankInfoDTO): Promise<any> {
    try {
      const authInfo = await getCustomerAuthInfo(req.headers);
      const customerid = ObjectId(authInfo._id);
      const old: any = await this.settingCustomerModel.findOne({ customerid }, { bankInfo: 1 }).lean();
      const oldBank = old?.bankInfo || {};

      // Only the bank fields are taken from the request (never verified / verifiedBy); a field not sent keeps its value
      const bankInfo: any = {};
      for (const key of ['accountNo', 'holderName', 'accountType', 'bankName', 'branch', 'ifsc', 'image']) {
        const value = (bankInfoDto as any)?.[key];
        if (value !== undefined && value !== null) bankInfo[key] = String(value).trim();
        else if (oldBank[key] !== undefined) bankInfo[key] = oldBank[key];
      }

      // Redemptions are paid to the verified account, so a new account / IFSC has to be verified again
      // and the payout beneficiary of the old account is removed.
      const bankChanged = normalizeAccountNo(bankInfo.accountNo) !== normalizeAccountNo(oldBank.accountNo)
        || normalizeIfsc(bankInfo.ifsc) !== normalizeIfsc(oldBank.ifsc);
      if (!bankChanged) {
        if (oldBank.verified !== undefined) bankInfo.verified = oldBank.verified;
        if (oldBank.verifiedBy !== undefined) bankInfo.verifiedBy = oldBank.verifiedBy;
      } else {
        bankInfo.verified = false;
        const customer: any = await this.customerModel.findById(customerid, { benifresiry: 1 }).lean();
        const bankBeneficiaryId = customer?.benifresiry?.bankAccountBeneficiaryId;
        if (bankBeneficiaryId) await this.deleteBenifresiry(bankBeneficiaryId);
        await this.customerModel.updateOne({ _id: customerid }, {
          $set: { "verified.bankVerified": false, "kycChecked.bank": null, "kycRejected.bank": null, "benifresiry.bankAccountBeneficiaryId": "" },
        });
      }

      return await this.settingCustomerModel.findOneAndUpdate({ customerid },
        {
          $set: {
            bankInfo,
          },
        },
        { new: true, upsert: true, setDefaultsOnInsert: false }
      )
        .lean();
    } catch (err) {
      throw new BadRequestException("Invalid email or password.");
    }
  };

  async getCustomerBankInfo(id: any): Promise<any> {
    try {
      const data = await this.settingCustomerModel
        .aggregate([
          { $match: { customerid: ObjectId(id) } },
          {
            $project: {
              _id: 1,
              accountNo: { $ifNull: ["$bankInfo.accountNo", ""] },
              holderName: { $ifNull: ["$bankInfo.holderName", ""] },
              accountType: { $ifNull: ["$bankInfo.accountType", ""] },
              bankName: { $ifNull: ["$bankInfo.bankName", ""] },
              branch: { $ifNull: ["$bankInfo.branch", ""] },
              ifsc: { $ifNull: ["$bankInfo.ifsc", ""] },
              image: { $ifNull: ["$bankInfo.image", ""] },
              upiNumber: { $ifNull: ["$upiInfo.upiNumber", ""] },
              upiHolderName: { $ifNull: ["$upiInfo.upiHolderName", ""] },
              upiVerified: { $ifNull: ["$upiInfo.verified", false] },
              verified: { $ifNull: ["$bankInfo.verified", false] },
            },
          },
          { $limit: 1 },
        ])
        .exec();
      if (!data) {
        throw new BadRequestException("Data Not Found");
      }
      return new GetCustomerInfoDto(data[0]);
    } catch (e) {
      throw new InternalServerErrorException(
        "error while getting customer details" + e
      );
    }
  };

  public async updateProfileImage(customerAvatarDto: CustomerAvatarDto, customerid): Promise<any> {
    try {
      return await this.customerModel.findOneAndUpdate({ _id: ObjectId(customerid) }, customerAvatarDto, {
        new: true,
        upsert: true,
        setDefaultsOnInsert: false,
      })
        .lean();
    } catch (err) {
      throw new BadRequestException(err);
    }
  };

  public async loyaltyDashboard(customerid: any): Promise<any> {
    try {
      return await this.getCustomerBankInfo(customerid);
    } catch (err) {
      throw new BadRequestException(err);
    }
  };

  // Same SFA customer sync as the cron (manual trigger)
  public async bulkCustomerInsert(): Promise<any> {
    return syncCustomersFromSfa({
      customerModel: this.customerModel,
      userModel: this.userModel,
      getNewRefNo: () => this.getNewRefNoCustomer(),
      onCreated: async (doc) => {
        const { points } = await this.welcomePointsSetting();
        if (points.welcome && doc.customerType === "Mechanic") {
          await this.welcomeTransactionsPoints(doc, points.welcome);
        }
      },
    });
  };

  public async checkCustomerExist(email: string, mobile: any) {
    const user = await this.customerModel.findOne({ $or: [{ email: email }, { mobile: mobile }] })
      .select("_id");
    return (!user) ? true : false
  };

  public async filterCustomerExist(data: Array<CustomerDto>) {
    return Promise.all(data.filter(async (customer) => {
      let existrow = await this.checkCustomerExist(customer.email, customer.mobile)
      return existrow === false;
    }).map(function (customer) {
      return customer;
    })
    )
  };

  public async customerUploadFromFile(data: any) {
    return await Promise.all(data.map(async (customer) => {
      this.customerModel.findOneAndUpdate({ mobile: customer.mobile }, { $set: { firmName: customer.firmName, contactPerson: customer.contactPerson, phoneCode: customer.phoneCode, mobile: customer.mobile, customerType: customer.mobile, password: customer.password, address: { address: customer.address, postalCode: customer.postalCode, city: customer.city, state: customer.state, country: 'India' } } }, { new: true, useFindAndModify: false, upsert: true }).then((result) => {
        return result;
      });
    }))
  };

  // Sends the customer (with its _id) to SFA, which answers with the SFA customer id saved here as sfaCustomerId.
  // A failure is only logged: the customer is already saved in Gajra Gro and the request must not fail.
  public async signupFromGajraMlp(data): Promise<any> {
    const customer = typeof data?.toObject === 'function' ? data.toObject() : { ...data };
    // Inactive customers are not synced to SFA
    if (customer?.active === false) {
      return;
    }
    const coordinates = customer?.location?.coordinates || customer?.address?.coordinates;
    const payload = {
      ...customer,
      _id: customer?._id?.toString(),
      mobile: normalizeMobile(customer?.mobile),
      ...(Array.isArray(coordinates) && coordinates.length >= 2
        ? { latitude: Number(coordinates[1]), longitude: Number(coordinates[0]) }
        : {}),
    };

    try {
      const response = await axios.post(sfaUrl('signupFromGajraMlp'), payload, sfaRequestConfig());
      const sfaCustomerId = Number(response?.data?.customer_id);
      if (customer?._id && sfaCustomerId && customer.sfaCustomerId !== sfaCustomerId) {
        await this.customerModel.updateOne({ _id: customer._id }, { $set: { sfaCustomerId } }).exec();
      }
      return response;
    } catch (error) {
      console.error('SFA signupFromGajraMlp failed for customer', customer?._id?.toString(), error?.response?.data || error?.message);
    }
  };

  // Sends the customer's active / inactive status to SFA, so a customer switched off here is switched off there too.
  // A failure is only logged: the status is already saved in Gajra Gro.
  public async pushStatusToSfa(customer: any): Promise<void> {
    if (!customer?._id || typeof customer.active !== 'boolean') {
      return;
    }
    try {
      await axios.post(sfaUrl('customerStatusFromGajraGro'), {
        sfaCustomerId: customer.sfaCustomerId || '',
        groCustomerId: customer._id.toString(),
        mobile: normalizeMobile(customer.mobile),
        active: customer.active,
      }, sfaRequestConfig());
    } catch (error) {
      console.error('SFA status sync failed for customer', customer._id.toString(), error?.response?.data || error?.message);
    }
  };

  // SFA posts { sfaCustomerId, groCustomerId, mobile, active } when a customer is switched active / inactive there.
  // Saved straight on the customer, so it is not sent back to SFA.
  public async customerStatusFromSfa(body: any): Promise<any> {
    const active = body?.active === true || body?.active === 'true' || body?.active === 1 || body?.active === '1'
      ? true
      : body?.active === false || body?.active === 'false' || body?.active === 0 || body?.active === '0'
        ? false
        : null;
    if (active === null) {
      throw new BadRequestException('active must be true or false');
    }

    const or: any[] = [];
    if (body?.groCustomerId && ObjectId.isValid(body.groCustomerId)) {
      or.push({ _id: ObjectId(body.groCustomerId) });
    }
    if (Number(body?.sfaCustomerId)) {
      or.push({ sfaCustomerId: Number(body.sfaCustomerId) });
    }
    const mobile = normalizeMobile(body?.mobile);
    if (mobile.length === 10) {
      or.push({ mobile });
    }
    if (!or.length) {
      throw new BadRequestException('sfaCustomerId, groCustomerId or mobile is required');
    }

    // Prefer the linked ids over the mobile
    const candidates = await this.customerModel.find({ $or: or }).select('_id sfaCustomerId mobile').exec();
    const customer = candidates.find((c: any) => c._id.toString() === String(body?.groCustomerId))
      || candidates.find((c: any) => Number(body?.sfaCustomerId) && c.sfaCustomerId === Number(body.sfaCustomerId))
      || candidates[0];
    if (!customer) {
      return { updated: 0, message: 'Customer not found in Gajra Gro' };
    }
    await this.customerModel.updateOne({ _id: customer._id }, { $set: { active } }).exec();
    return { updated: 1, customerid: customer._id.toString() };
  };

  // SFA posts { sfaCustomerId, groCustomerId, mobile, userMobile, reportingMobile } when a customer's assigned user
  // changes in SFA: the same user (matched by mobile, SFA users are synced here) becomes its Assigned User here.
  // An empty userMobile clears it; a user not on Gajra Gro yet leaves the customer as it is.
  public async customerAssignFromSfa(body: any): Promise<any> {
    const or: any[] = [];
    if (body?.groCustomerId && ObjectId.isValid(body.groCustomerId)) {
      or.push({ _id: ObjectId(body.groCustomerId) });
    }
    if (Number(body?.sfaCustomerId)) {
      or.push({ sfaCustomerId: Number(body.sfaCustomerId) });
    }
    const mobile = normalizeMobile(body?.mobile);
    if (mobile.length === 10) {
      or.push({ mobile });
    }
    if (!or.length) {
      throw new BadRequestException('sfaCustomerId, groCustomerId or mobile is required');
    }

    // Prefer the linked ids over the mobile
    const candidates = await this.customerModel.find({ $or: or }).select('_id sfaCustomerId mobile').exec();
    const customer = candidates.find((c: any) => c._id.toString() === String(body?.groCustomerId))
      || candidates.find((c: any) => Number(body?.sfaCustomerId) && c.sfaCustomerId === Number(body.sfaCustomerId))
      || candidates[0];
    if (!customer) {
      return { updated: 0, message: 'Customer not found in Gajra Gro' };
    }

    const userMobile = normalizeMobile(body?.userMobile);
    if (userMobile.length !== 10) {
      await this.customerModel.updateOne({ _id: customer._id }, { $set: { userAssign: {} } } as any).exec();
      return { updated: 1, customerid: customer._id.toString(), userid: null };
    }
    const [user] = await this.groUsersBySfaMobiles([userMobile]);
    if (!user) {
      return { updated: 0, customerid: customer._id.toString(), message: 'Assigned user is not on Gajra Gro yet' };
    }
    const [reporting] = await this.groUsersBySfaMobiles([body?.reportingMobile]);
    const userAssign: any = { userid: user._id };
    if (reporting) {
      userAssign.reporting = reporting._id;
    }
    await this.customerModel.updateOne({ _id: customer._id }, { $set: { userAssign } } as any).exec();
    return { updated: 1, customerid: customer._id.toString(), userid: user._id.toString() };
  };

  // SFA posts { sfaCustomerId, groCustomerId, mobile }: that customer's KYC documents (read only) for the SFA
  // customer page. Images are relative upload paths; SFA prefixes its Gajra Gro image URL.
  public async customerKycForSfa(body: any): Promise<any> {
    const or: any[] = [];
    if (body?.groCustomerId && ObjectId.isValid(body.groCustomerId)) {
      or.push({ _id: ObjectId(body.groCustomerId) });
    }
    if (Number(body?.sfaCustomerId)) {
      or.push({ sfaCustomerId: Number(body.sfaCustomerId) });
    }
    const mobile = normalizeMobile(body?.mobile);
    if (mobile.length === 10) {
      or.push({ mobile });
    }
    if (!or.length) {
      throw new BadRequestException('sfaCustomerId, groCustomerId or mobile is required');
    }

    const candidates: any[] = await this.customerModel.find({ $or: or }).select('_id sfaCustomerId mobile kycInfo verified kycChecked').lean().exec();
    const customer = candidates.find((c: any) => c._id.toString() === String(body?.groCustomerId))
      || candidates.find((c: any) => Number(body?.sfaCustomerId) && c.sfaCustomerId === Number(body.sfaCustomerId))
      || candidates[0];
    if (!customer) {
      return { found: false, message: 'Customer not found in Gajra Gro' };
    }

    const setting: any = await this.settingCustomerModel.findOne({ customerid: customer._id }).select('bankInfo upiInfo').lean().exec();
    return { found: true, groCustomerId: customer._id.toString(), ...this.sfaKycPayload(customer, setting) };
  };

  // KYC documents of one customer as SFA reads them (customer needs kycInfo, verified, kycChecked; setting bankInfo, upiInfo)
  private sfaKycPayload(customer: any, setting: any): any {
    const kyc = customer.kycInfo || {};
    const verified = customer.verified || {};
    const bank = setting?.bankInfo || {};
    const upi = setting?.upiInfo || {};
    const str = (v: any) => (v === undefined || v === null ? '' : String(v));
    // Verified (approved) documents count as checked too
    const checkedOf = (doc: string, isVerified: boolean) => {
      const c = (customer.kycChecked || {})[doc];
      return {
        checked: isVerified || !!c?.checked,
        checkedBy: c?.checked ? str(c.byName) : '',
        checkedAt: c?.checked && c.at ? new Date(c.at).toISOString() : '',
        approved: !!c?.checked && !!c?.approved,
        approvedBy: c?.checked && c?.approved ? str(c.approvedByName) : '',
        approvedAt: c?.checked && c?.approved && c.approvedAt ? new Date(c.approvedAt).toISOString() : '',
      };
    };

    return {
      gstin: { number: str(kyc.gstinNo), image: str(kyc.gstinImage), verified: !!verified.gstinVerified, ...checkedOf('gstin', !!verified.gstinVerified) },
      pan: { number: str(kyc.panNo), image: str(kyc.panImage), verified: !!verified.panVerified, ...checkedOf('pan', !!verified.panVerified) },
      aadhar: {
        number: str(kyc.aadharNo),
        frontImage: str(kyc.aadharFrontImage),
        backImage: str(kyc.aadharBackImage),
        verified: !!verified.aadharVerified, ...checkedOf('aadhar', !!verified.aadharVerified),
      },
      other: {
        name: str(kyc.otherName),
        number: str(kyc.otherNo),
        frontImage: str(kyc.otherFrontImage),
        backImage: str(kyc.otherBackImage),
        verified: !!verified.otherVerified, ...checkedOf('other', !!verified.otherVerified),
      },
      bank: {
        accountNo: str(bank.accountNo),
        holderName: str(bank.holderName),
        bankName: str(bank.bankName),
        branch: str(bank.branch),
        ifsc: str(bank.ifsc),
        image: str(kyc.passbookImage || bank.image),
        verified: !!verified.bankVerified, ...checkedOf('bank', !!verified.bankVerified),
      },
      upi: {
        upiNumber: str(upi.upiNumber),
        holderName: str(upi.upiHolderName),
        image: str(kyc.upiImage || upi.image),
        verified: !!verified.upiVerified, ...checkedOf('upi', !!verified.upiVerified),
      },
    };
  };

  // Gajra Gro users of an SFA user: SFA users are synced to Gajra Gro by mobile (allUsersToGajraMlp)
  private async groUserIdsBySfaMobile(userMobile: any): Promise<any[]> {
    const mobile = normalizeMobile(userMobile);
    if (mobile.length !== 10) {
      throw new BadRequestException('userMobile is required');
    }
    const users: any[] = await this.userModel.find({ mobile: { $in: [Number(mobile), mobile] } } as any).select('_id').lean().exec();
    return users.map((u: any) => u._id);
  }

  // Gajra Gro users of several SFA users (an SFA user's reporting team), by mobile
  private async groUsersBySfaMobiles(userMobiles: any): Promise<any[]> {
    const mobiles = Array.from(new Set((Array.isArray(userMobiles) ? userMobiles : [])
      .map((m: any) => normalizeMobile(m)).filter((m: string) => m.length === 10)));
    if (!mobiles.length) {
      return [];
    }
    return await this.userModel.find({ mobile: { $in: [...mobiles, ...mobiles.map(Number)] } } as any)
      .select('_id mobile firstName lastName').lean().exec();
  }

  // KYC documents the sales team has checked in the CRM and that still wait for approval
  private pendingKycDocs(customer: any): string[] {
    const checked = customer.kycChecked || {};
    const verified = customer.verified || {};
    return ['gstin', 'pan', 'aadhar', 'other', 'bank', 'upi']
      .filter((doc) => checked[doc]?.checked && !checked[doc]?.approved && !verified[`${doc}Verified`]);
  }

  /**
   * SFA app KYC tab: { userMobile } -> customers assigned (Assigned User) to that SFA user on Gajra Gro with a
   * document checked by the sales team and not approved yet, with their KYC documents.
   */
  public async checkedKycCustomersForSfa(body: any): Promise<any> {
    // userMobiles: the SFA user and their reporting team (managers see their team's customers too)
    const teamUsers = await this.groUsersBySfaMobiles(Array.isArray(body?.userMobiles) ? [body?.userMobile, ...body.userMobiles] : []);
    const userIds = teamUsers.length ? teamUsers.map((u: any) => u._id) : await this.groUserIdsBySfaMobile(body?.userMobile);
    if (!userIds.length) {
      return { rows: [], message: 'Your user is not on Gajra Gro yet' };
    }
    const userOf = new Map(teamUsers.map((u: any) => [String(u._id), u]));
    const customers: any[] = await this.customerModel.find({
      'userAssign.userid': { $in: userIds },
      $or: ['gstin', 'pan', 'aadhar', 'other', 'bank', 'upi'].map((doc) => ({ [`kycChecked.${doc}.checked`]: true })),
    } as any)
      .select('_id sfaCustomerId firmName contactPerson mobile customerType kycInfo verified kycChecked userAssign')
      .sort({ createdAt: -1 })
      .limit(500)
      .lean()
      .exec();
    const pending = customers.filter((c) => this.pendingKycDocs(c).length);
    const settings: any[] = pending.length
      ? await this.settingCustomerModel.find({ customerid: { $in: pending.map((c) => c._id) } } as any).select('customerid bankInfo upiInfo').lean().exec()
      : [];
    const settingOf = new Map(settings.map((st: any) => [String(st.customerid), st]));
    return {
      rows: pending.map((c) => ({
        groCustomerId: c._id.toString(),
        sfaCustomerId: c.sfaCustomerId || null,
        firmName: c.firmName || '',
        contactPerson: c.contactPerson || '',
        mobile: c.mobile || '',
        customerType: c.customerType || '',
        assignedUserMobile: normalizeMobile(userOf.get(String(c?.userAssign?.userid || ''))?.mobile),
        assignedUserName: [userOf.get(String(c?.userAssign?.userid || ''))?.firstName, userOf.get(String(c?.userAssign?.userid || ''))?.lastName].filter(Boolean).join(' '),
        pending: this.pendingKycDocs(c),
        ...this.sfaKycPayload(c, settingOf.get(c._id.toString())),
      })),
    };
  };

  /**
   * SFA app KYC tab: { userMobile, groCustomerId, kycdocs, action: approve | reject } by the sales person the
   * customer is assigned to, on a document the sales team has checked.
   */
  public async kycActionFromSfa(body: any): Promise<any> {
    const doc = String(body?.kycdocs || '');
    if (!['gstin', 'pan', 'aadhar', 'other', 'bank', 'upi'].includes(doc)) {
      throw new BadRequestException('Invalid KYC document');
    }
    if (!['approve', 'reject'].includes(body?.action)) {
      throw new BadRequestException('action must be approve or reject');
    }
    if (!body?.groCustomerId || !ObjectId.isValid(body.groCustomerId)) {
      throw new BadRequestException('groCustomerId is required');
    }
    const userIds = await this.groUserIdsBySfaMobile(body?.userMobile);
    // teamMobiles: the acting SFA user's reporting team, so a manager can act on the team's customers too
    const teamIds = (await this.groUsersBySfaMobiles(body?.teamMobiles)).map((u: any) => u._id);
    const customer: any = await this.customerModel.findOne({ _id: ObjectId(body.groCustomerId) })
      .select('_id userAssign kycChecked verified').lean().exec();
    if (!customer) {
      throw new NotFoundException('Customer not found');
    }
    const assignedTo = String(customer?.userAssign?.userid || '');
    if (![...userIds, ...teamIds].some((id) => String(id) === assignedTo)) {
      throw new BadRequestException('This customer is not assigned to you or your team');
    }
    if (!this.pendingKycDocs(customer).includes(doc)) {
      throw new BadRequestException('This document is not waiting for approval');
    }

    if (body.action === 'approve') {
      // A document another customer has also uploaded cannot be approved (rejecting is still allowed).
      await this.assertNoKycDuplicate(customer._id, doc);
      // Approved by the sales person; the sales team then verifies it in the CRM (Checked -> Approved -> Verified)
      const approver: any = await this.userModel.findById(customer.userAssign.userid).select('firstName lastName').lean().exec();
      await this.customerModel.updateOne({ _id: customer._id }, {
        $set: {
          [`kycChecked.${doc}.approved`]: true,
          [`kycChecked.${doc}.approvedBy`]: customer.userAssign.userid,
          // approverName: the SFA user who approved (the assigned user or their manager)
          [`kycChecked.${doc}.approvedByName`]: String(body?.approverName || '').trim() || [approver?.firstName, approver?.lastName].filter(Boolean).join(' '),
          [`kycChecked.${doc}.approvedAt`]: new Date(),
        },
      } as any).exec();
    } else {
      await this.kycRejected({ customerid: customer._id, kycdocs: doc } as any);
    }
    return { success: true, action: body.action, kycdocs: doc };
  };

  /**
   * { month: "YYYY-MM" }: points, redeemed points and coupon scans of every mechanic in that month (India time),
   * for the SFA Mechanic Category report and dashboard. Points = every credit (coupon scans, scheme points,
   * welcome points); scans = distinct coupons of the credits, since one coupon gets a credit row per matching
   * scheme; redeemed = points of the redemptions requested in the month that ended in status Success (a
   * rejected / failed / pending request keeps its debit row, so debits are not used).
   * Welcome point rows carry no customerType, so mechanics are picked by the customer's own type.
   */
  // CRM customer list tiles: mechanics, points and average points per category (saved loyaltyCategory)
  public async mechanicCategorySummary(): Promise<any> {
    const rows = await this.customerModel.aggregate([
      { $match: { customerType: /^mechanic$/i, "loyaltyCategory.category": { $in: MECHANIC_CATEGORIES } } },
      {
        $group: {
          _id: "$loyaltyCategory.category",
          count: { $sum: 1 },
          points: { $sum: { $ifNull: ["$loyaltyCategory.points", 0] } },
          period: { $max: "$loyaltyCategory.period" },
          updatedAt: { $max: "$loyaltyCategory.updatedAt" },
        }
      },
    ]).exec();
    const total = rows.reduce((sum, r) => sum + r.count, 0);
    const totalPoints = rows.reduce((sum, r) => sum + r.points, 0);
    const categories = MECHANIC_CATEGORIES.map((category) => {
      const r = rows.find((row) => row._id === category) || { count: 0, points: 0 };
      return {
        category,
        count: r.count,
        share: total ? r.count / total : 0,
        points: Math.round(r.points),
        avgPoints: r.count ? Math.round(r.points / r.count) : 0,
      };
    });
    const latest = rows.reduce((a, r) => (!a || (r.updatedAt && r.updatedAt > a.updatedAt) ? r : a), null);
    return {
      period: latest?.period || "",
      updatedAt: latest?.updatedAt || null,
      total: { count: total, points: Math.round(totalPoints), avgPoints: total ? Math.round(totalPoints / total) : 0 },
      categories,
    };
  };

  // Recomputes every mechanic's loyalty category now (the daily cron does the same)
  public async refreshMechanicCategories(): Promise<any> {
    return refreshMechanicCategories(this.customerModel, this.transactionModel);
  };

  /**
   * Customer id => [{ division, points, scans }] of the credits between from and to, split by the category
   * (categoryName) of the credit's product. Counted as in customerMonthlySummary: every credit's points, distinct
   * coupons as scans. Credits without a product, or a product without a category, are division ''.
   */
  private async monthlyDivisionSplit(from: Date, to: Date): Promise<Map<string, any[]>> {
    const rows = await this.transactionModel.aggregate([
      { $match: { transactionType: 'Cr', createdAt: { $gte: from, $lt: to } } },
      {
        $group: {
          _id: { customerid: '$customerid', coupon: { $ifNull: ['$coupon', ''] }, productid: { $ifNull: ['$productid', null] } },
          points: { $sum: '$points' },
        }
      },
      {
        $group: {
          _id: { customerid: '$_id.customerid', productid: '$_id.productid' },
          points: { $sum: '$points' },
          scans: { $sum: { $cond: [{ $ne: ['$_id.coupon', ''] }, 1, 0] } },
        }
      },
    ]).allowDiskUse(true).exec();

    // product id => category name
    const productIds = [...new Set(rows.map((r: any) => r._id.productid).filter(Boolean).map(String))].map((id: string) => ObjectId(id));
    const products: any[] = productIds.length
      ? await this.transactionModel.db.collection('products').find({ _id: { $in: productIds } }, { projection: { categoryid: 1 } }).toArray()
      : [];
    const categoryIds = [...new Set(products.map((p: any) => p.categoryid).filter(Boolean).map(String))].map((id: string) => ObjectId(id));
    const categories: any[] = categoryIds.length
      ? await this.transactionModel.db.collection('categories').find({ _id: { $in: categoryIds } }, { projection: { categoryName: 1 } }).toArray()
      : [];
    const categoryName = new Map<string, string>(categories.map((c: any) => [String(c._id), String(c.categoryName || '').trim()] as [string, string]));
    const divisionOf = new Map<string, string>(products.map((p: any) => [String(p._id), categoryName.get(String(p.categoryid)) || ''] as [string, string]));

    const byCustomer = new Map<string, Map<string, { points: number; scans: number }>>();
    rows.forEach((r: any) => {
      if (!r._id.customerid) return;
      const customer = String(r._id.customerid);
      const division = r._id.productid ? (divisionOf.get(String(r._id.productid)) || '') : '';
      if (!byCustomer.has(customer)) byCustomer.set(customer, new Map());
      const split = byCustomer.get(customer);
      const t = split.get(division) || { points: 0, scans: 0 };
      t.points += r.points || 0;
      t.scans += r.scans || 0;
      split.set(division, t);
    });
    const result = new Map<string, any[]>();
    byCustomer.forEach((split, customer) => {
      result.set(customer, [...split.entries()].map(([division, t]) => ({ division, points: t.points, scans: t.scans })));
    });
    return result;
  };

  public async mechanicMonthlySummary(body: any): Promise<any> {
    return this.customerMonthlySummary(body, /^mechanic$/i);
  };

  public async retailerMonthlySummary(body: any): Promise<any> {
    return this.customerMonthlySummary(body, /^retailer$/i);
  };

  // points, redeemed points and unique coupon scans of that month for every customer of the type; or of the days
  // { from: "YYYY-MM-DD", to: "YYYY-MM-DD" } (India time, at most 62) instead, for the SFA dashboard's Today
  private async customerMonthlySummary(body: any, customerType: RegExp): Promise<any> {
    const istOffset = 330 * 60 * 1000;
    const day = /^\d{4}-\d{2}-\d{2}$/;
    const month = String(body?.month || '');
    let from: Date;
    let to: Date;
    if (body?.from || body?.to) {
      const fromDay = String(body?.from || '');
      const toDay = String(body?.to || fromDay);
      if (!day.test(fromDay) || !day.test(toDay) || fromDay > toDay) {
        throw new BadRequestException('from / to must be YYYY-MM-DD, from <= to');
      }
      from = new Date(Date.parse(fromDay + 'T00:00:00Z') - istOffset);
      to = new Date(Date.parse(toDay + 'T00:00:00Z') + 24 * 3600 * 1000 - istOffset);
      if (to.getTime() - from.getTime() > 62 * 24 * 3600 * 1000) {
        throw new BadRequestException('at most 62 days per call');
      }
    } else {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
        throw new BadRequestException('month must be YYYY-MM');
      }
      const [year, mon] = month.split('-').map(Number);
      from = new Date(Date.UTC(year, mon - 1, 1) - istOffset);
      to = new Date(Date.UTC(year, mon, 1) - istOffset);
    }

    const credits = await this.transactionModel.aggregate([
      { $match: { transactionType: 'Cr', createdAt: { $gte: from, $lt: to } } },
      // one row per customer + coupon first, so a coupon credited by two schemes is one scan
      {
        $group: {
          _id: { customerid: '$customerid', coupon: { $ifNull: ['$coupon', ''] } },
          points: { $sum: '$points' },
        }
      },
      {
        $group: {
          _id: '$_id.customerid',
          points: { $sum: '$points' },
          scans: { $sum: { $cond: [{ $ne: ['$_id.coupon', ''] }, 1, 0] } },
        }
      },
    ]).allowDiskUse(true).exec();

    const redemptions = await this.transactionModel.db.collection('redemptions').aggregate([
      { $match: { status: { $regex: /^success$/i }, createdAt: { $gte: from, $lt: to } } },
      { $group: { _id: '$customerid', redeemed: { $sum: '$points' } } },
    ]).toArray();

    // customer id => totals of the month
    const totals = new Map<string, { points: number; scans: number; redeemed: number }>();
    const totalsOf = (id: any) => {
      const key = String(id);
      if (!totals.has(key)) totals.set(key, { points: 0, scans: 0, redeemed: 0 });
      return totals.get(key);
    };
    credits.forEach((c: any) => {
      if (!c._id) return;
      const t = totalsOf(c._id);
      t.points += c.points || 0;
      t.scans += c.scans || 0;
    });
    redemptions.forEach((r: any) => {
      if (r._id) totalsOf(r._id).redeemed += r.redeemed || 0;
    });

    // { divisions: true }: also each customer's points and scans per product category (division) of the scanned
    // coupons; credits without a product (welcome / scheme points) go under ''
    const divisions = body?.divisions ? await this.monthlyDivisionSplit(from, to) : null;

    const ids = [...totals.keys()].map((id) => ObjectId(id));
    const customers = await this.customerModel
      .find({ _id: { $in: ids }, customerType })
      .select('sfaCustomerId mobile')
      .lean()
      .exec();
    const rows = customers.map((customer: any) => {
      const t = totals.get(String(customer._id));
      const row: any = {
        groCustomerId: String(customer._id),
        sfaCustomerId: customer.sfaCustomerId,
        mobile: customer.mobile,
        points: t.points,
        redeemed: t.redeemed,
        scans: t.scans,
      };
      if (divisions) row.divisions = divisions.get(String(customer._id)) || [];
      return row;
    });

    return { month, from: body?.from || null, to: body?.to || body?.from || null, count: rows.length, rows };
  };

  /**
   * { from: "YYYY-MM-DD", to: "YYYY-MM-DD", groCustomerIds: [...] }: points and coupon scans of those customers
   * per day (India time), for the SFA Month Movement report (scans of the mechanics an employee visited).
   * Same counting as mechanicMonthlySummary: every credit's points, distinct coupons as scans. At most 62 days
   * and 5000 customers per call.
   */
  public async customerDailyScans(body: any): Promise<any> {
    const day = /^\d{4}-\d{2}-\d{2}$/;
    const fromDay = String(body?.from || '');
    const toDay = String(body?.to || '');
    if (!day.test(fromDay) || !day.test(toDay) || fromDay > toDay) {
      throw new BadRequestException('from / to must be YYYY-MM-DD, from <= to');
    }
    const istOffset = 330 * 60 * 1000;
    const from = new Date(Date.parse(fromDay + 'T00:00:00Z') - istOffset);
    const to = new Date(Date.parse(toDay + 'T00:00:00Z') + 24 * 3600 * 1000 - istOffset);
    if (to.getTime() - from.getTime() > 62 * 24 * 3600 * 1000) {
      throw new BadRequestException('at most 62 days per call');
    }
    const ids = (Array.isArray(body?.groCustomerIds) ? body.groCustomerIds : [])
      .map((id: any) => String(id))
      .filter((id: string) => ObjectId.isValid(id));
    if (ids.length > 5000) {
      throw new BadRequestException('at most 5000 customers per call');
    }
    if (!ids.length) {
      return { from: fromDay, to: toDay, count: 0, rows: [] };
    }

    const rows = await this.transactionModel.aggregate([
      { $match: { customerid: { $in: ids.map((id: string) => ObjectId(id)) }, transactionType: 'Cr', createdAt: { $gte: from, $lt: to } } },
      {
        $group: {
          _id: {
            customerid: '$customerid',
            date: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: '+05:30' } },
            coupon: { $ifNull: ['$coupon', ''] },
          },
          points: { $sum: '$points' },
        }
      },
      {
        $group: {
          _id: { customerid: '$_id.customerid', date: '$_id.date' },
          points: { $sum: '$points' },
          scans: { $sum: { $cond: [{ $ne: ['$_id.coupon', ''] }, 1, 0] } },
        }
      },
    ]).allowDiskUse(true).exec();

    return {
      from: fromDay,
      to: toDay,
      count: rows.length,
      rows: rows.map((r: any) => ({ groCustomerId: String(r._id.customerid), date: r._id.date, points: r.points || 0, scans: r.scans || 0 })),
    };
  };

  public async welcomeTransactionsPoints(data, points): Promise<any> {
    const refno = await this.getNewRefNoTransaction();
    const customer = await this.customerModel.findOne({ _id: data._id });

    this.transactionModel.create({ customeType: customer.customerType, customerid: data._id, points: points, pointType: 'Welcome Point', transactionType: 'Cr', refno: refno }, function (err, doc) {
      return doc
    })
  };

  public async welcomePointsSetting() {
    return await this.projectSettingModel.findOne({}).select('points').exec()
  };

  public async hasSeenWelcome(customerid: any): Promise<any> {
    try {
      return await this.settingCustomerModel.findOneAndUpdate({ customerid: customerid }, { $set: { "points.has_seen_welcome": true } }, { new: true, useFindAndModify: false, upsert: true }).then((setting) => {
        if (!setting) throw new BadRequestException('Error in Seen Welcome');
        return setting;
      });
    }
    catch (e) {
      throw new InternalServerErrorException(e);
    }
  };

  public async bulkCustomerUpdate(): Promise<any> {
    const customers = await this.customerModel.find().select('mobile').exec();
    const mappedArray = await Promise.all(customers.map(async (customer: any) => {
      await this.customerModel.findOneAndUpdate({ _id: ObjectId(customer._id) },
        {
          $set: { userAssign: {} },
        },
        { new: true, setDefaultsOnInsert: false }
      )
        .lean();
      return customer;
    })
    );
    return customers
    // const saltOrRounds = 10;
    // await axios.get('https://gajragears.fieldkonnect.io/api/allCustomersToGajraMlp').then(async (response: any) => {
    //   if (response?.data?.status === 'success') {
    //     const mappedArray = await Promise.all(response?.data?.data.map(async (customer: any) => {
    //       const createdby = await this.userModel.findOne({ mobile: customer.createdby }).select('_id').exec()
    //       const executive = await this.userModel.findOne({ mobile: customer.executive }).select('_id').exec()
    //       customer.createdBy = createdby._id
    //       customer.userAssign = [{ userid: executive._id }]
    //       await this.customerModel.findOneAndUpdate({ mobile: customer.mobile },
    //         {
    //           $set: {
    //             createdBy: createdby._id,
    //             userAssign: [{ userid: executive._id }],
    //             mobile: customer.mobile10
    //           },
    //         },
    //         { new: true }
    //       )
    //         .lean();
    //       return customer;
    //     })
    //     );
    //     return mappedArray
    //   }
    // })
    //   .catch((error) => {
    //     console.log('error', error);
    //     throw new BadRequestException(error);
    //   });
  };

  public async bankAccountVerified(customerIdDTO: CustomerIdDTO): Promise<any> {
    try {
      return await this.settingCustomerModel.findOneAndUpdate({ customerid: ObjectId(customerIdDTO.customerid) },
        {
          $set: {
            "bankInfo.verified": true,
          },
        },
        { new: true, useFindAndModify: false }
      )
        .then(async (setting) => {
          if (!setting)
            throw new BadRequestException("Customer Info Not Exist");
          const findCustomer = await this.settingCustomerModel.aggregate([
            { $match: { customerid: ObjectId(customerIdDTO.customerid) } },
            {
              $lookup: {
                from: "customers",
                localField: "customerid",
                foreignField: "_id",
                pipeline: [
                  { $project: { _id: 1, firmName: 1, deviceInfo: 1, } }
                ],
                as: "customerInfo",
              },
            },
            { $unwind: { "path": "$customerInfo", "preserveNullAndEmptyArrays": true } },
            {
              $project: {
                firmName: { $ifNull: ["$customerInfo.firmName", ""] },
                deviceToken: { $ifNull: ["$customerInfo.deviceInfo.deviceToken", ""] },
              }
            }

          ])
          if (findCustomer.length > 0) {
            await PushNotification(`${findCustomer[0].deviceToken}`, "Payee is Approved ✅", `${findCustomer[0].firmName}, your payee is approved`, "Neft");
          }
          return setting;
        });
    } catch (err) {
      throw new BadRequestException("Customer Info Not Exist");
    }
  };

  /**
   * Normalises parent fields sent from the CRM form.
   * - parentid (existing customer) wins and clears parentName.
   * - A typed parentName is linked to an existing customer when the firm name matches,
   *   otherwise it is stored as plain text.
   * - Both empty clears the parent on update and is dropped on create.
   */
  private async resolveParentCustomer(dto: any, selfId?: string): Promise<void> {
    const parentid = dto.parentid ? dto.parentid.toString().trim() : "";
    const parentName = dto.parentName ? dto.parentName.toString().trim() : "";
    if (dto.parentid === undefined && dto.parentName === undefined) return;

    if (parentid) {
      if (!ObjectId.isValid(parentid)) throw new BadRequestException("Invalid parent customer");
      if (selfId && parentid === selfId.toString()) throw new BadRequestException("Customer cannot be its own parent");
      const parent = await this.customerModel.findById(parentid).select("_id").exec();
      if (!parent) throw new BadRequestException("Parent customer not found");
      dto.parentid = [parent._id];
      dto.parentName = "";
      return;
    }

    if (parentName) {
      const escaped = parentName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = await this.customerModel
        .findOne({
          firmName: { $regex: `^${escaped}$`, $options: "i" },
          ...(selfId ? { _id: { $ne: ObjectId(selfId) } } : {}),
        })
        .select("_id")
        .exec();
      dto.parentid = match ? [match._id] : [];
      dto.parentName = match ? "" : parentName;
      return;
    }

    if (selfId) {
      dto.parentid = [];
      dto.parentName = "";
    } else {
      delete dto.parentid;
      delete dto.parentName;
    }
  }

  // Parent options: customers already linked as a parent + manually typed parent names
  async getParentCustomersDropDown(): Promise<any> {
    try {
      const parentIds = await this.customerModel.distinct("parentid", { parentid: { $exists: true, $ne: [] } }).exec();
      const parents = parentIds.length
        ? await this.customerModel
          .find({ _id: { $in: parentIds } })
          .select("_id firmName contactPerson mobile")
          .sort({ firmName: 1 })
          .lean()
          .exec()
        : [];
      const options: Array<any> = parents.map((p: any) => ({
        value: p._id.toString(),
        label: [p.firmName || p.contactPerson, p.mobile].filter(Boolean).join("_"),
        parentName: "",
      }));

      const names: string[] = await this.customerModel.distinct("parentName", { parentName: { $nin: [null, ""] } }).exec();
      names
        .sort((a, b) => a.localeCompare(b))
        .forEach((name) => options.push({ value: "", label: name, parentName: name }));
      return options;
    } catch (e) {
      throw new InternalServerErrorException("error while getting parent customers " + e);
    }
  }

  async getCustomersDropDown(): Promise<any> {
    try {

      const data = await this.customerModel.aggregate([
        {
          $lookup: {
            from: "redemptions",
            localField: "_id",
            foreignField: "customerid",
            pipeline: [
              { $project: { _id: 1, points: 1 } },
            ],
            as: "redemptionInfo",
          },
        }
        ,
        {
          $project: {
            _id: 0,
            label: {
              $concat: [
                { $ifNull: ["$firmName", "$contactPerson"] },
                "_",
                { $ifNull: ["$mobile", ""] },
              ],
            },
            value: { $ifNull: ["$_id", ""] },

            panVerified: { $ifNull: ["$verified.panVerified", false] },
            aadharVerified: { $ifNull: ["$verified.aadharVerified", false] },
            otherVerified: { $ifNull: ["$verified.otherVerified", false] },
            bankVerified: { $ifNull: ["$verified.bankVerified", false] },
            totalRedemption: {
              $ifNull: [
                { $sum: "$redemptionInfo.points" },
                0
              ]
            },

          },
        },
      ]).exec()
      if (!data) {
        throw new BadRequestException('Data Not Found');
      }
      return data;
    } catch (e) {
      throw new InternalServerErrorException('error while getting country' + e);
    }
  };

  public async updateUpiInfo(upiInfoDto: UpiInfoDTO): Promise<any> {
    try {
      const customerid = ObjectId(upiInfoDto.customerid);
      const old: any = await this.settingCustomerModel.findOne({ customerid }, { upiInfo: 1 }).lean();
      const oldUpi = old?.upiInfo || {};
      const upiNumber = upiInfoDto.upiNumber ?? oldUpi.upiNumber;
      const upiInfo: any = { upiNumber, upiHolderName: upiInfoDto.upiHolderName ?? oldUpi.upiHolderName, customerid };

      // Redemptions are paid to the verified UPI id, so a new UPI id has to be verified again
      // and the payout beneficiary of the old one is removed. An unchanged UPI id stays verified.
      if (normalizeVpa(upiNumber) === normalizeVpa(oldUpi.upiNumber)) {
        for (const key of ['verified', 'verifiedBy', 'image', 'paidBy']) {
          if (oldUpi[key] !== undefined) upiInfo[key] = oldUpi[key];
        }
      } else {
        upiInfo.verified = false;
        const customer: any = await this.customerModel.findById(customerid, { benifresiry: 1 }).lean();
        const upiBeneficiaryId = customer?.benifresiry?.upiBeneficiaryId;
        if (upiBeneficiaryId) await this.deleteBenifresiry(upiBeneficiaryId);
        await this.customerModel.updateOne({ _id: customerid }, {
          $set: { "verified.upiVerified": false, "kycChecked.upi": null, "kycRejected.upi": null, "benifresiry.upiBeneficiaryId": "" },
        });
      }

      return await this.settingCustomerModel.findOneAndUpdate({ customerid },
        {
          $set: {
            upiInfo,
            customerid
          },
        },
        { new: true, upsert: true, setDefaultsOnInsert: false }
      )
        .lean();
    } catch (err) {
      throw new BadRequestException("Invalid email or password.");
    }
  };

  public async customerUpiVerified(upiVerifiedDTO: UpiVerifiedDTO): Promise<any> {
    try {
      this.customerModel.findOneAndUpdate({ _id: ObjectId(upiVerifiedDTO.customerid) }, { $set: { "verified.upiVerified": true } }, { new: true, useFindAndModify: false, upsert: true })
      return await this.settingCustomerModel.findOneAndUpdate({ customerid: ObjectId(upiVerifiedDTO.customerid) },
        { $set: { "upiInfo.verified": true } },
        { new: true, useFindAndModify: false }
      )
        .then((setting) => {
          if (!setting)
            throw new BadRequestException("Customer Info Not Exist");
          return setting;
        });

    } catch (err) {
      throw new BadRequestException("Customer Info Not Exist");
    }
  };

  public async clearUpiInfo(customerIdDTO: CustomerIdDTO): Promise<any> {
    try {
      await this.customerModel.findOneAndUpdate({ _id: ObjectId(customerIdDTO.customerid) }, { $set: { "verified.upiVerified": false } }, { new: true, useFindAndModify: false, upsert: true })
      return await this.settingCustomerModel.findOneAndUpdate({ customerid: ObjectId(customerIdDTO.customerid) },
        {
          $set: {
            upiInfo: {}
          },
        },
        { new: true, useFindAndModify: false }
      )
        .then((setting) => {
          if (!setting)
            throw new BadRequestException("Customer Info Not Exist");
          return setting;
        });
    } catch (err) {
      throw new BadRequestException("Customer Info Not Exist");
    }
  };

  public async clearBankInfo(customerIdDTO: CustomerIdDTO): Promise<any> {
    try {
      return await this.settingCustomerModel.findOneAndUpdate({ customerid: ObjectId(customerIdDTO.customerid) },
        {
          $set: {
            bankInfo: {}
          },
        },
        { new: true, useFindAndModify: false }
      )
        .then(async (setting) => {
          if (!setting)
            throw new BadRequestException("Customer Info Not Exist");
          const findCustomer = await this.customerModel.findOne({ _id: ObjectId(customerIdDTO.customerid) })
          if (findCustomer && findCustomer.deviceInfo.deviceToken) {
            const token = findCustomer.deviceInfo.deviceToken

            await PushNotification(`${token}`, `Payee is Rejected 🚫`, `${findCustomer.firmName}, your payee is rejected.`, "Neft");

          }
          return setting;
        });
    } catch (err) {
      throw new BadRequestException("Customer Info Not Exist");
    }
  };

  public async getNewRefNoCustomer(): Promise<number> {
    const customer = await this.customerModel.findOne({}).select('refno').sort({ refno: -1 }).exec();
    return (customer && customer.refno) ? customer.refno + 1 : 1;
  };

  public async getNewRefNoTransaction(): Promise<number> {
    const transaction = await this.transactionModel.findOne({}).select('refno').sort({ refno: -1 }).exec();
    return (transaction && transaction.refno) ? transaction.refno + 1 : 1;
  };

  async getCustomerOtpLog(paginationDto: PaginationRequestDto): Promise<any> {
    try {
      const currentPage = paginationDto.currentPage || 1
      const recordPerPage = paginationDto.recordPerPage || 1000
      const data = await this.otpLogModel.aggregate([
        // {
        //   $project: {
        //     _id: 1,
        //     createdAt: { $dateToString: { format: "%Y-%m-%d %H:%M", date: "$createdAt" } },
        //     mobile: { $toInt: "$mobile" },
        //   },
        // },
        {
          $lookup: {
            from: "customers",
            localField: "mobile",
            foreignField: "mobile",
            pipeline: [
              { $project: { _id: 1, firmName: 1, contactPerson: 1, mobile: 1, address: 1, deviceInfo: 1, loginAt: 1 } }
            ],
            as: "customerInfo",
          },
        },
        { $unwind: { "path": "$customerInfo", "preserveNullAndEmptyArrays": true } },
        {
          $project: {
            _id: 1,
            createdAt: { $dateToString: { format: "%Y-%m-%d %H:%M:%S", date: "$createdAt" } },
            mobile: { $ifNull: ["$mobile", ""] },
            otp: { $ifNull: ["$otp", ""] },
            firmName: { $ifNull: ["$customerInfo.firmName", ""] },
            contactPerson: { $ifNull: ["$customerInfo.contactPerson", ""] },
            state: { $ifNull: ["$customerInfo.address.state", ""] },
            city: { $ifNull: ["$customerInfo.address.city", ""] },
            address: { $ifNull: ["$customerInfo.address.address", ""] },
            postalCode: { $ifNull: ["$customerInfo.address.postalCode", ""] },
            appVersion: { $ifNull: ["$customerInfo.deviceInfo.appVersion", ""] },
            deviceType: { $ifNull: ["$customerInfo.deviceInfo.deviceType", ""] },
            deviceName: { $ifNull: ["$customerInfo.deviceInfo.deviceName", ""] },
            loginAt: { $ifNull: ["$customerInfo.loginAt", ""] },
          },
        },
        {
          $match: {
            $or: [
              { firmName: { $regex: paginationDto.search, '$options': 'i' } },
              { contactPerson: { $regex: paginationDto.search, '$options': 'i' } },
              { mobile: { $regex: paginationDto.search, '$options': 'i' } },
            ],
          },
        },
        { $sort: { createdAt: -1 } },
        {
          $facet: {
            paginate: [
              { $count: "totalDocs" },
              { $addFields: { recordPerPage: recordPerPage, currentPage: currentPage } }
            ],
            docs: [
              { $skip: (currentPage - 1) * recordPerPage },
              { $limit: recordPerPage }
            ]
          }
        }
      ])
        .exec();
      if (!data) {
        throw new BadRequestException("Data Not Found");
      }
      return new GetAllCustomerDto(data[0]);
    } catch (e) {
      throw new InternalServerErrorException("error while getting customer details" + e);
    }
  };

  public async bulkCustomerDelete(customerIdDTO: CustomerIdArrayDTO): Promise<any> {
    const mappedArray = await Promise.all(customerIdDTO.customerids.map(async (customer: any) => {
      await this.transactionModel.deleteMany({ customerid: ObjectId(customer) })
      await this.settingCustomerModel.deleteMany({ customerid: ObjectId(customer) })
      return await this.customerModel.findOneAndDelete(ObjectId(customer))
    })
    );
    return mappedArray
  };

  public async remainingCustomerWelcomePoints(customerIdDTO: CustomerIdArrayDTO): Promise<any> {
    return await Promise.all(customerIdDTO.customerids.map(async (customerid: any) => {
      const customer = await this.customerModel.findById(customerid).select('customerType').exec();

      if (!customer) {
        return {
          customerid,
          credited: false,
          message: 'Customer not found',
        };
      }

      if (customer.customerType !== 'Mechanic') {
        return {
          customerid,
          credited: false,
          message: 'Welcome points can only be credited to a Mechanic',
        };
      }

      const existingWelcomeTransaction = await this.transactionModel.findOne({
        customerid: ObjectId(customerid),
        transactionType: 'Cr',
        pointType: /^welcome point$/i,
      }).select('_id points').lean().exec();

      if (existingWelcomeTransaction) {
        return {
          customerid,
          credited: false,
          alreadyCredited: true,
          points: existingWelcomeTransaction.points,
          message: 'Welcome points already credited',
        };
      }

      const refno = await this.getNewRefNoTransaction();
      const transaction = await this.transactionModel.create({
        customerType: customer.customerType,
        customerid: ObjectId(customerid),
        points: 50,
        pointType: 'Welcome Point',
        transactionType: 'Cr',
        refno,
      });

      return {
        customerid,
        credited: true,
        alreadyCredited: false,
        points: 50,
        transactionid: transaction._id,
        message: '50 welcome points credited successfully',
      };
    }));
  };

  // Builds the $set updates for a KYC document's number and the extra details typed in
  // the admin viewer (used by both verify and "checked"). Blank values keep stored data.
  private buildKycDetailSets(verifiedTo: string, docNo?: string, details?: Record<string, string>) {
    const hasDocNo = typeof docNo === 'string' && docNo !== '';

    // Where each document's number lives: on the customer (kycInfo) or on the
    // customer's settings (bank / UPI).
    const customerNoPath = {
      'verified.gstinVerified': 'kycInfo.gstinNo',
      'verified.panVerified': 'kycInfo.panNo',
      'verified.aadharVerified': 'kycInfo.aadharNo',
      'verified.otherVerified': 'kycInfo.otherNo',
    }[verifiedTo];
    const settingNoPath = {
      'verified.bankVerified': 'bankInfo.accountNo',
      'verified.upiVerified': 'upiInfo.upiNumber',
    }[verifiedTo];

    if (hasDocNo) {
      if (verifiedTo == 'verified.panVerified' && !/^[A-Z]{5}[0-9]{4}[A-Z]$/i.test(docNo))
        throw new BadRequestException("Invalid PAN number");
      if (verifiedTo == 'verified.aadharVerified' && !/^[0-9]{12}$/.test(docNo))
        throw new BadRequestException("Invalid Aadhaar number");
      if (verifiedTo == 'verified.bankVerified' && !/^\d{9,18}$/.test(docNo))
        throw new BadRequestException("Invalid bank account number");
    }

    const customerSet: any = {};
    if (hasDocNo && customerNoPath) {
      const upper = ['kycInfo.gstinNo', 'kycInfo.panNo'].includes(customerNoPath);
      customerSet[customerNoPath] = upper ? docNo.toUpperCase() : docNo;
    }
    const settingSet: any = {};
    if (hasDocNo && settingNoPath) settingSet[settingNoPath] = docNo;

    // Extra details edited in the viewer, whitelisted per document.
    const detailPaths: Record<string, { customer?: string; setting?: string }> = {
      contactPerson: { customer: 'contactPerson' },
      firmName: { customer: 'firmName' },
      holderName: { setting: 'bankInfo.holderName' },
      bankName: { setting: 'bankInfo.bankName' },
      ifsc: { setting: 'bankInfo.ifsc' },
    };
    const allowedDetails: string[] = {
      'verified.gstinVerified': ['firmName'],
      'verified.panVerified': ['contactPerson', 'firmName'],
      'verified.aadharVerified': ['contactPerson'],
      'verified.otherVerified': ['contactPerson'],
      'verified.bankVerified': ['holderName', 'bankName', 'ifsc', 'contactPerson'],
      'verified.upiVerified': ['contactPerson'],
    }[verifiedTo] || [];
    const input = details || {};
    for (const key of allowedDetails) {
      const value = input[key];
      if (typeof value !== 'string') continue;
      const trimmed = value.trim();
      if (!trimmed) continue;
      const path = detailPaths[key];
      const finalValue = key === 'ifsc' ? trimmed.toUpperCase() : trimmed;
      if (key === 'ifsc' && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(finalValue))
        throw new BadRequestException("Invalid IFSC code");
      if (path.customer) customerSet[path.customer] = finalValue;
      if (path.setting) settingSet[path.setting] = finalValue;
    }
    return { customerSet, settingSet };
  }

  // Display names of the KYC documents, used in the duplicate-document messages.
  private static readonly KYC_DOC_LABELS: Record<string, string> = {
    gstin: 'GSTIN', pan: 'PAN', aadhar: 'Aadhaar', other: 'Document', bank: 'Bank account', upi: 'UPI ID',
  };

  /**
   * Other customers who have the same KYC document number (GSTIN / PAN / Aadhaar / other / bank account / UPI ID).
   * docNo: the number typed in the CRM viewer; when blank, the number stored for this customer is used.
   * Spaces, hyphens and letter case are ignored, so "1234 5678 9012" matches "123456789012".
   * Returns [] when there is no number to compare.
   */
  public async findKycDuplicates(customerid: any, doc: string, docNo?: string): Promise<any[]> {
    const customerNoField: Record<string, string> = {
      gstin: 'kycInfo.gstinNo', pan: 'kycInfo.panNo', aadhar: 'kycInfo.aadharNo', other: 'kycInfo.otherNo',
    };
    const settingNoField: Record<string, string> = { bank: 'bankInfo.accountNo', upi: 'upiInfo.upiNumber' };
    if (!customerNoField[doc] && !settingNoField[doc]) return [];
    if (!customerid || !ObjectId.isValid(String(customerid))) return [];
    const selfId = ObjectId(String(customerid));

    let number = typeof docNo === 'string' ? docNo : '';
    if (!number.trim()) {
      if (customerNoField[doc]) {
        const self: any = await this.customerModel.findOne({ _id: selfId }).select('kycInfo').lean().exec();
        number = String(self?.kycInfo?.[customerNoField[doc].split('.')[1]] || '');
      } else {
        const setting: any = await this.settingCustomerModel.findOne({ customerid: selfId }).select('bankInfo upiInfo').lean().exec();
        number = String(doc === 'bank' ? setting?.bankInfo?.accountNo || '' : setting?.upiInfo?.upiNumber || '');
      }
    }
    const chars = number.replace(/[\s-]/g, '').split('');
    if (!chars.length) return [];
    // Same characters, ignoring case and any spaces / hyphens between them.
    const pattern = new RegExp(`^[\\s-]*${chars.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s-]*')}[\\s-]*$`, 'i');

    let otherIds: any[];
    if (customerNoField[doc]) {
      otherIds = (await this.customerModel.find({ _id: { $ne: selfId }, [customerNoField[doc]]: pattern })
        .select('_id').limit(20).lean().exec()).map((c: any) => c._id);
    } else {
      otherIds = (await this.settingCustomerModel.find({ customerid: { $ne: selfId }, [settingNoField[doc]]: pattern })
        .select('customerid').limit(20).lean().exec()).map((s: any) => s.customerid).filter(Boolean);
    }
    if (!otherIds.length) return [];

    const customers: any[] = await this.customerModel.find({ _id: { $in: otherIds } })
      .select('_id refno sfaCustomerId firmName contactPerson mobile phoneCode customerType address active verified createdAt')
      .sort({ createdAt: 1 }).lean().exec();
    return customers.map((c: any) => ({
      _id: String(c._id),
      refno: c.refno ?? null,
      sfaCustomerId: c.sfaCustomerId ?? null,
      firmName: c.firmName || '',
      contactPerson: c.contactPerson || '',
      mobile: c.mobile || '',
      phoneCode: c.phoneCode || '+91',
      customerType: c.customerType || '',
      city: c.address?.city || '',
      state: c.address?.state || '',
      active: c.active !== false,
      // whether the other customer's copy of this document is already verified
      documentVerified: !!c.verified?.[`${doc}Verified`],
      createdAt: c.createdAt || null,
      documentNo: number.trim(),
    }));
  }

  /**
   * Blocks Checked / Approve / Verify of a KYC document that another customer has also uploaded.
   * The response carries the other customers (`duplicates`) so the CRM can show who they are.
   */
  private async assertNoKycDuplicate(customerid: any, doc: string, docNo?: string): Promise<void> {
    const duplicates = await this.findKycDuplicates(customerid, doc, docNo);
    if (!duplicates.length) return;
    const label = CustomersService.KYC_DOC_LABELS[doc] || 'document';
    const who = duplicates.slice(0, 3)
      .map((d) => `${d.firmName || d.contactPerson || 'Customer'} (${d.mobile || 'no mobile'})`)
      .join(', ');
    const more = duplicates.length > 3 ? ` and ${duplicates.length - 3} more` : '';
    throw new ConflictException({
      message: `This ${label} is already uploaded by another customer: ${who}${more}. It cannot be checked, approved or verified.`,
      kycdocs: doc,
      duplicates,
    });
  }

  public async kycVerified(kycVerifiedDTO: KycVerifiedDTO): Promise<any> {
    const isVerified = kycVerifiedDTO.verified !== false;
    // A document another customer has also uploaded cannot be verified (un-verifying is always allowed).
    const verifyDoc = (/^verified\.(gstin|pan|aadhar|other|bank|upi)Verified$/.exec(kycVerifiedDTO.verifiedTo) || [])[1];
    if (isVerified && verifyDoc) {
      await this.assertNoKycDuplicate(kycVerifiedDTO.customerid, verifyDoc, kycVerifiedDTO.docNo);
    }
    const sets = this.buildKycDetailSets(
      kycVerifiedDTO.verifiedTo,
      kycVerifiedDTO.docNo,
      isVerified ? kycVerifiedDTO.details : undefined
    );
    const customerSet: any = { ...sets.customerSet, [kycVerifiedDTO.verifiedTo]: isVerified };
    // a verified document is no longer rejected
    const verifiedDoc = (/^verified\.(\w+)Verified$/.exec(kycVerifiedDTO.verifiedTo) || [])[1];
    if (isVerified && verifiedDoc) customerSet[`kycRejected.${verifiedDoc}`] = null;
    const settingSet: any = sets.settingSet;
    if (kycVerifiedDTO.verifiedTo == 'verified.upiVerified') settingSet['upiInfo.verified'] = isVerified;

    try {
      if (Object.keys(settingSet).length) {
        await this.settingCustomerModel.findOneAndUpdate({ customerid: ObjectId(kycVerifiedDTO.customerid) },
          { $set: settingSet },
          { new: true, useFindAndModify: false, upsert: true }
        );
      }

      return await this.customerModel.findOneAndUpdate({ _id: ObjectId(kycVerifiedDTO.customerid) },
        {
          $set: customerSet
        },
        { new: true, useFindAndModify: false }
      )
        .then(async (setting) => {
          if (!setting)
            throw new BadRequestException("Customer Info Not Exist");
          // No "approved" push when an admin un-verifies.
          if (!isVerified) return setting;
          const findCustomer = await this.customerModel.findOne({ _id: ObjectId(kycVerifiedDTO.customerid) })
          if (findCustomer && findCustomer.deviceInfo?.deviceToken) {
            const token = findCustomer.deviceInfo.deviceToken

            let stringValue = "";
            if (kycVerifiedDTO.verifiedTo == "verified.addressVerified") {
              stringValue = "address";

            } else if (kycVerifiedDTO.verifiedTo == "verified.panVerified") {
              stringValue = "pan";
            } else if (kycVerifiedDTO.verifiedTo == "verified.gstinVerified") {
              stringValue = "gst";
            } else if (kycVerifiedDTO.verifiedTo == "verified.aadharVerified") {
              stringValue = "aadharVerified";
            } else if (kycVerifiedDTO.verifiedTo == "verified.bankVerified") {
              stringValue = "bankVerified";
            } else if (kycVerifiedDTO.verifiedTo == "verified.upiVerified") {
              stringValue = "upiVerified";
            }

            await PushNotification(`${token}`, ` KYC is Approved ✅`, `${findCustomer.firmName}, your KYC Document ${stringValue} is Approved `, "Profile");

          }
          return setting;
        });
    } catch (err) {
      throw new BadRequestException("Customer Info Not Exist");
    }
  };

  // Whether a KYC document was submitted at all (an image or its number), so it can be checked / rejected.
  // A document never submitted is missing, not rejected.
  private async kycDocSubmitted(customerid: any, doc: string): Promise<boolean> {
    const fields: Record<string, string[]> = {
      gstin: ['gstinImage', 'gstinNo'], pan: ['panImage', 'panNo'],
      aadhar: ['aadharFrontImage', 'aadharBackImage', 'aadharNo'],
      other: ['otherFrontImage', 'otherBackImage', 'otherNo'], bank: ['passbookImage'], upi: ['upiImage'],
    };
    if (!fields[doc]) return true;
    const customer: any = await this.customerModel.findOne({ _id: ObjectId(customerid) }).select('kycInfo').lean().exec();
    if (!customer) return true; // "not found" is reported by the caller
    if (fields[doc].some((field) => !!String(customer?.kycInfo?.[field] || '').trim())) return true;
    if (doc === 'bank' || doc === 'upi') {
      // bank account / UPI id saved without an image (mobile Profile) is still something to review
      const setting: any = await this.settingCustomerModel.findOne({ customerid: ObjectId(customerid) }).select('bankInfo upiInfo').lean().exec();
      return !!String(doc === 'bank' ? setting?.bankInfo?.accountNo || '' : setting?.upiInfo?.upiNumber || '').trim();
    }
    return false;
  }

  // CRM "Checked" checkbox: the sales team has checked this KYC document (before / without approving it)
  public async kycChecked(kycCheckedDTO: KycCheckedDTO, authInfo: any): Promise<any> {
    const checked = kycCheckedDTO.checked === true;
    // A document can be checked only once a sales person (Assigned User) is assigned to the customer;
    // un-checking is always allowed
    if (checked) {
      if (!(await this.kycDocSubmitted(kycCheckedDTO.customerid, kycCheckedDTO.kycdocs))) {
        throw new BadRequestException('This document is not uploaded yet');
      }
      const current: any = await this.customerModel.findOne({ _id: ObjectId(kycCheckedDTO.customerid) }).select('userAssign').lean().exec();
      if (!current) {
        throw new NotFoundException('Customer not found');
      }
      const assignedId = current?.userAssign?.userid ? String(current.userAssign.userid) : '';
      const assigned = ObjectId.isValid(assignedId)
        && await this.customerModel.db.collection('users').countDocuments({ _id: ObjectId(assignedId) }, { limit: 1 }) > 0;
      if (!assigned) {
        throw new BadRequestException('Please assign a sales person to this customer first');
      }
      // A document another customer has also uploaded cannot be checked (un-checking is always allowed).
      await this.assertNoKycDuplicate(kycCheckedDTO.customerid, kycCheckedDTO.kycdocs, kycCheckedDTO.docNo);
    }
    const existing: any = await this.customerModel.findOne({ _id: ObjectId(kycCheckedDTO.customerid) }).select('kycChecked').lean().exec();
    const newlyChecked = checked && !existing?.kycChecked?.[kycCheckedDTO.kycdocs]?.checked;
    if (existing?.kycChecked?.[kycCheckedDTO.kycdocs]?.approved) {
      throw new BadRequestException('This document is already approved by the sales person; verify or reject it');
    }
    // Save whatever the admin typed in the viewer (number / bank details) with the check.
    const verifiedTo = `verified.${kycCheckedDTO.kycdocs}Verified`;
    const detailSets = checked
      ? this.buildKycDetailSets(verifiedTo, kycCheckedDTO.docNo, kycCheckedDTO.details)
      : { customerSet: {}, settingSet: {} };
    if (Object.keys(detailSets.settingSet).length) {
      await this.settingCustomerModel.findOneAndUpdate({ customerid: ObjectId(kycCheckedDTO.customerid) },
        { $set: detailSets.settingSet },
        { new: true, useFindAndModify: false, upsert: true }
      );
    }
    const value = checked
      ? {
        checked: true,
        by: authInfo?._id && ObjectId.isValid(authInfo._id) ? ObjectId(authInfo._id) : undefined,
        byName: [authInfo?.firstName, authInfo?.lastName].filter(Boolean).join(" "),
        at: new Date(),
      }
      : null;
    const customer = await this.customerModel.findOneAndUpdate(
      { _id: ObjectId(kycCheckedDTO.customerid) },
      // un-checking removes the mark: a null mark (with no image) is how older rejections show in the Rejected filter
      checked
        ? { $set: { ...detailSets.customerSet, [`kycChecked.${kycCheckedDTO.kycdocs}`]: value } }
        : { $unset: { [`kycChecked.${kycCheckedDTO.kycdocs}`]: "" } },
      { new: true, useFindAndModify: false }
    ).select('_id kycChecked').lean().exec();
    if (!customer) {
      throw new NotFoundException('Customer not found');
    }
    if (newlyChecked) {
      // Not awaited: the CRM check must not wait for / fail on the SFA push notification
      this.notifySfaKycChecked(kycCheckedDTO.customerid, kycCheckedDTO.kycdocs, value?.byName || '');
    }
    return customer;
  };

  // SFA app: push "KYC waiting for your approval" to the SFA user (Assigned User) of the customer
  private async notifySfaKycChecked(customerId: any, kycdocs: string, checkedByName: string): Promise<void> {
    try {
      const customer: any = await this.customerModel.findOne({ _id: ObjectId(customerId) })
        .select('_id sfaCustomerId firmName contactPerson userAssign').lean().exec();
      const assignedId = customer?.userAssign?.userid ? String(customer.userAssign.userid) : '';
      if (!ObjectId.isValid(assignedId)) {
        return;
      }
      const user: any = await this.userModel.findById(assignedId).select('mobile').lean().exec();
      const userMobile = normalizeMobile(user?.mobile);
      if (userMobile.length !== 10) {
        return;
      }
      await axios.post(sfaUrl('kycCheckedFromGajraGro'), {
        userMobile,
        groCustomerId: customer._id.toString(),
        sfaCustomerId: customer.sfaCustomerId || null,
        firmName: customer.firmName || '',
        contactPerson: customer.contactPerson || '',
        kycdocs,
        checkedByName,
      }, sfaRequestConfig());
    } catch (err) {
      console.log('SFA KYC notification failed:', err?.message || err);
    }
  }

  public async kycRejected(kycRejectDTO: KycRejectDTO): Promise<any> {
    // a document never uploaded is missing, not rejected
    if (!(await this.kycDocSubmitted(kycRejectDTO.customerid, kycRejectDTO.kycdocs))) {
      throw new BadRequestException('This document is not uploaded yet');
    }
    try {
      // A rejection keeps the uploaded document (images, number, bank / UPI details) so it can still be
      // seen in the CRM; only its status changes. The customer replaces it by uploading again.
      const updateDocs = {}
      if (kycRejectDTO.kycdocs === 'upi') {
        await this.settingCustomerModel.updateOne({ customerid: ObjectId(kycRejectDTO.customerid) },
          { $set: { "upiInfo.verified": false } }
        ).exec();
      }
      const findCustomer = await this.customerModel.findOne({ _id: ObjectId(kycRejectDTO.customerid) })

      if (findCustomer && findCustomer.deviceInfo) {
        const token = findCustomer.deviceInfo.deviceToken
        try {
          await PushNotification(`${token}`, ` KYC is Rejected 🚫`, `${findCustomer.firmName}, your KYC Document ${kycRejectDTO.kycdocs} is rejected`, "Profile");
        } catch (error) {
          // console.log(error);
        }
      }

      // A rejected document has to be checked again by the sales team
      updateDocs[`kycChecked.${kycRejectDTO.kycdocs}`] = null;
      // remembered for the "Rejected" KYC status filter until a new image is uploaded or it is verified
      updateDocs[`kycRejected.${kycRejectDTO.kycdocs}`] = { at: new Date() };
      updateDocs[`verified.${kycRejectDTO.kycdocs}Verified`] = false;
      return await this.customerModel.findOneAndUpdate({ _id: ObjectId(kycRejectDTO.customerid) },
        {
          $set: updateDocs
        },
        { new: false, useFindAndModify: false }
      )
        .then((setting) => {
          if (!setting)
            throw new BadRequestException("Customer Info Not Exist");
          return setting;
        });
    } catch (err) {
      throw new BadRequestException("Customer Info Not Exist");
    }
  };

  async getListWithStatus(statusListDto: CustomerListWithStatusDTO): Promise<any> {
    try {
      const data = await this.customerModel
        .aggregate([
          {
            $match: {
              $and: [
                { status: { $in: statusListDto.status } },
              ],
              $or: [
                { firmName: { $regex: statusListDto.search, '$options': 'i' } },
                { contactPerson: { $regex: statusListDto.search, '$options': 'i' } },
                { mobile: { $regex: statusListDto.search, '$options': 'i' } },
              ],
            },
          },
          {
            $project: {
              createdAt: { $dateToString: { format: "%Y-%m-%d %H:%M", date: "$createdAt" } },
              _id: 1,
              firmName: { $ifNull: ["$firmName", ""] },
              contactPerson: { $ifNull: ["$contactPerson", ""] },
            },
          },
          { $sort: { createdAt: -1 } },
        ])
        .exec();
      if (!data) {
        throw new BadRequestException("Data Not Found");
      }
      return new GetAllCustomerDto(data);
    } catch (e) {
      throw new InternalServerErrorException("error while getting customer details" + e);
    }
  };

  async pendingPayee(): Promise<any> {
    try {
      const data = await this.settingCustomerModel.aggregate([
        {
          $match: {
            $or: [
              { "bankInfo.accountNo": { $ne: "" } },
              { "upiInfo.upiNumber": { $ne: "" } },
              { "bankInfo.verified": { $ne: true } },
              { "upiInfo.verified": { $ne: true } },
            ],
          }
        },
        {
          $lookup: {
            from: "customers",
            localField: "customerid",
            foreignField: "_id",
            pipeline: [
              { $project: { _id: 1, firmName: 1, contactPerson: 1, createdAt: 1 } }
            ],
            as: "customerInfo",
          },
        },
        { $unwind: { "path": "$customerInfo", "preserveNullAndEmptyArrays": true } },
        {
          $project: {
            createdAt: { $dateToString: { format: "%Y-%m-%d %H:%M", date: "$customerInfo.createdAt" } },
            _id: { $ifNull: ["$customerid", ""] },
            firmName: { $ifNull: ["$customerInfo.firmName", ""] },
            contactPerson: { $ifNull: ["$customerInfo.contactPerson", ""] },
          },
        },
        { $sort: { createdAt: -1 } },
      ])
        .exec();
      if (!data) {
        throw new BadRequestException("Data Not Found");
      }
      return new GetAllCustomerDto(data);
    } catch (e) {
      throw new InternalServerErrorException("error while getting customer details" + e);
    }
  };

  async importCustomers(req: Request, createProductDto: CustomersImportDto[]): Promise<any> {
    try {
      // console.log('Starting import with data length:', createProductDto.length);
      // get auth
      const authInfo = await getCustomerAuthInfo(req.headers);
      // console.log('AuthInfo:', authInfo);
      const dataArray = Array.isArray(createProductDto) ? createProductDto : Object.values(createProductDto);
      // refno is handed out synchronously so parallel rows never get the same number
      let nextRefNo = await this.getNewRefNoCustomer();
      const mappedArray = await Promise.all(dataArray.map(async (customer: any) => {
        let userAssign = {}
        // empty Excel cells arrive as undefined, and mobile often arrives as a number
        customer.email = customer.email ? String(customer.email).trim() : "";
        if (customer.email == "") {
          delete customer.email; // Remove empty email
        }
        if (customer.mobile !== undefined && customer.mobile !== null) {
          customer.mobile = String(customer.mobile).trim();
        }
        if (!customer.contactPerson || String(customer.contactPerson).trim() == "") {
          customer.contactPerson = customer.firmName;
        }

        if (customer.assignUser) {
          const [firstName, lastName] = customer.assignUser.split(" ");

          const findUser = await this.userModel.aggregate([
            {
              $match: {
                firstName: { $regex: new RegExp(`^${firstName}$`, 'i') },
                lastName: { $regex: new RegExp(`^${lastName}$`, 'i') }
              }
            }
          ]);
          if (customer.firmName == "Ajinkya motors-Yavatmal") {
            console.log(findUser)
          }
          userAssign = {
            userid: findUser.length > 0 ? findUser[0]._id : null
          };
        }

        let address: any = {
          address: customer.address,
          postalCode: customer.postalCode,
          city: customer.city,
          state: customer.state,
          country: customer.country,
        }
        var existUser: CustomerViewInterface = null
        if (customer.mobile) {
          // console.log('Searching by mobile:', customer.mobile);
          existUser = await this.customerModel.findOne({ mobile: customer.mobile }).select('_id').exec()
          // console.log('Found by mobile:', existUser);
        }
        // fall back to email only when mobile did not match, so a mobile match is not lost
        if (!existUser && customer.email) {
          existUser = await this.customerModel.findOne({ email: customer.email.trim() }).select('_id').exec();
        }
        const createdBy = await this.userModel.findOne({ _id: ObjectId(authInfo._id) }).select('_id').exec()
        customer.createdBy = createdBy._id
        if (customer.createdBy) {
          // console.log('Processing createdBy:', customer.createdBy);
          const createdBy = await this.userModel.findOne({ _id: ObjectId(customer.createdBy) }).select('_id').exec()
          // console.log('Found createdBy:', createdBy);
          if (createdBy) {
            customer.createdBy = createdBy._id
            // console.log('Set createdBy:', customer.createdBy);
          }
          else {
            await ['createdBy'].forEach(e => delete customer[e]);
          }
        }
        if (customer._id) {
          // console.log('Searching by _id:', customer._id);
          existUser = await this.customerModel.findOne({ _id: ObjectId(customer._id) }).select('_id').exec();
          // console.log('Found by _id:', existUser);
        }

        let userData: any = {};
        if (existUser && existUser != null) {
          // console.log('Finding userData for _id:', existUser._id);
          userData = await this.customerModel.findOne({ _id: ObjectId((existUser._id).toString()) });
          // console.log('Found userData:', userData ? 'yes' : 'no');
        }

        if (existUser && existUser != null) {
          // console.log('Processing address for existUser:', existUser._id);
          address = {
            address: customer.address ? customer.address : (userData.address ? userData.address.address : ""),
            postalCode: customer.postalCode ? customer.postalCode : (userData.address ? userData.address.postalCode : ""),
            city: customer.city ? customer.city : (userData.address ? userData.address.city : ""),
            state: customer.state ? customer.state : (userData.address ? userData.address.state : ""),
            country: customer.country ? customer.country : (userData.address ? userData.address.country : ""),
          }
        }

        await ['address', 'postalCode', 'city', 'state', 'country'].forEach(e => delete customer[e]);
        var firstTimeLogin = true;
        if (existUser && existUser != null) {
          // console.log('Checking firstTimeLogin for _id:', existUser._id);
          const findUser = await this.customerModel.findOne({ _id: existUser._id })
          // console.log('Found user for firstTimeLogin:', findUser ? 'yes' : 'no');
          if (findUser && findUser.firstTimeLogin == false) {
            firstTimeLogin = false
          } else {
            firstTimeLogin = true
          }
        }
        const toInsertUser = { ...customer, address: address, firstTimeLogin: firstTimeLogin, userAssign: userAssign }
        if (existUser && existUser != null) {
          // console.log('Processing existing user update for _id:', existUser._id);
          const user = await this.customerModel.findOne({ _id: existUser._id })
          // console.log('Found user for update:', user ? 'yes' : 'no');
          let addharNo = customer.aadharNo ? customer.aadharNo : (user.kycInfo ? user.kycInfo.aadharNo : "");
          let panNo = customer.panNo ? customer.panNo : (user.kycInfo ? user.kycInfo.panNo : "");

          if (customer.remark) {
            let remark = await this.remarkModel.findOne({ remark: customer.remark });
            if (remark && remark._id) {
              customer.remarkid = remark._id;
            } else if (user.remarkid && ObjectId.isValid(user.remarkid)) {
              customer.remarkid = user.remarkid;
            } else {
              customer.remarkid = null; // Explicitly set to null instead of deleting
            }
          } else if (user.remarkid) {
            customer.remarkid = user.remarkid;
          } else {
            customer.remarkid = null;
          }


          if (customer.AccountHolderName || customer.IFSCCode || customer.accountNo || customer.BankName || customer.bankVee) {
            // console.log('Processing bank info for _id:', existUser._id);
            const findSetting = await this.settingCustomerModel.findOne({ customerid: (existUser._id).toString() })
            // console.log('Found bank settings:', findSetting ? 'yes' : 'no');

            let bankInfoObj = {};
            let upiInfo = {};

            if (findSetting && findSetting != null) {
              bankInfoObj = {
                holderName: customer.AccountHolderName ? customer.AccountHolderName : (findSetting.bankInfo ? findSetting.bankInfo.holderName : ""),
                ifsc: customer.IFSCCode ? customer.IFSCCode : (findSetting.bankInfo ? findSetting.bankInfo.ifsc : ""),
                accountNo: customer.accountNo ? customer.accountNo : (findSetting.bankInfo ? findSetting.bankInfo.accountNo : ""),
                bankVee: customer.bankVee ? customer.bankVee : (findSetting.bankInfo ? findSetting.bankInfo.verified : false),
                bankName: customer.BankName ? customer.BankName : (findSetting.bankInfo ? findSetting.bankInfo.bankName : ""),
              }
            } else {
              bankInfoObj = {
                holderName: customer.AccountHolderName ? customer.AccountHolderName : (findSetting ? findSetting.bankInfo.holderName : ""),
                ifsc: customer.IFSCCode ? customer.IFSCCode : (findSetting ? findSetting.bankInfo.ifsc : ""),
                accountNo: customer.accountNo ? customer.accountNo : (findSetting ? findSetting.bankInfo.accountNo : ""),
                bankVee: customer.bankVee ? customer.bankVee : (findSetting ? findSetting.bankInfo.verified : false),
                bankName: customer.BankName ? customer.BankName : (findSetting ? findSetting.bankInfo.bankName : ""),
              }
              if (customer.UPIId) {
                upiInfo = {
                  upiNumber: customer.UPIId ? customer.UPIId : (findSetting ? findSetting.upiInfo.upiNumber : ""),
                }
              }

              const bank = new this.settingCustomerModel({
                ...bankInfoObj,
                customerid: new ObjectId((existUser._id).toString()),
              });
              bank.save()
            }

            await this.settingCustomerModel.findOneAndUpdate({ customerid: new ObjectId((existUser._id).toString()) }, {
              $set: { bankInfo: bankInfoObj, upiInfo: upiInfo },
            },
              { new: true, setDefaultsOnInsert: false })
          }

          if (customer.createdBy) {
            // console.log('Final createdBy check for _id:', existUser._id);
            const createdBy = await this.userModel.findOne({ _id: ObjectId(customer.createdBy) }).select('_id').exec();
            // console.log('Found final createdBy:', createdBy ? 'yes' : 'no');

            if (createdBy) {
              customer.createdBy = createdBy._id;
            } else {
              customer.createdBy = user.createdBy;
            }
          }
          // customers imported earlier were saved without refno; give them one now
          const refnoSet = user.refno ? {} : { refno: nextRefNo++ };
          return await this.customerModel.findOneAndUpdate({ _id: existUser._id },
            {
              $set: { ...toInsertUser, ...refnoSet, "kycInfo.addharNo": addharNo, "kycInfo.panNo": panNo, remarkid: customer.remarkid, address: address, createdBy: customer.createdBy },
            },
            { new: true, setDefaultsOnInsert: false }
          )
            .lean();
        }
        else {
          // console.log('Creating new customer:', customer.mobile || customer.email);
          if (!customer.firmName || !customer.mobile) {
            return { error: "firmName and mobile are required", firmName: customer.firmName, mobile: customer.mobile };
          }
          try {
            return await this.customerModel.create({ ...toInsertUser, refno: nextRefNo++ });
          } catch (err) {
            console.error('importCustomers create failed:', customer.mobile, err.message);
            return { error: err.message, firmName: customer.firmName, mobile: customer.mobile };
          }
        }
      })
      );
      return new GetAllCustomerDto(mappedArray);
    }
    catch (e) {
      console.error('Error in importCustomers:', e);
      // console.error('Error stack:', e.stack);
      throw new InternalServerErrorException('error while getting product details' + e,);
    }
  };

  public async deleteBenifresiry(beneficiaryId) {
    await deleteCashfreeBeneficiary(beneficiaryId);
  }

  public async updateCustomerBankInfo(bankInfoDto: BankInfoDTO, customerid, upiInfo: UpiInfoDTO): Promise<any> {
    try {
      const customerData = await this.customerModel.findOne({ _id: ObjectId(customerid) });
      const settingData: any = await this.settingCustomerModel.findOne({ customerid: ObjectId(customerid) }).lean();
      const oldBank = settingData?.bankInfo || {};
      const oldUpi = settingData?.upiInfo || {};
      const filled = (v: any) => typeof v === 'string' ? v.trim() !== '' && v !== 'undefined' && v !== 'null' : v != null;

      // Only fields the admin actually filled are written. Blank fields keep
      // the stored value, and verified / verifiedBy / branch are never
      // touched, so saving the KYC form can't wipe or un-verify existing data.
      const settingSet: any = {};
      for (const key of ['accountNo', 'holderName', 'bankName', 'ifsc', 'accountType', 'image']) {
        if (filled((bankInfoDto as any)?.[key])) settingSet[`bankInfo.${key}`] = String((bankInfoDto as any)[key]).trim();
      }
      for (const key of ['upiNumber', 'upiHolderName']) {
        if (filled((upiInfo as any)?.[key])) settingSet[`upiInfo.${key}`] = String((upiInfo as any)[key]).trim();
      }

      // The payout beneficiary is tied to the account / VPA, so drop it only
      // when those actually change.
      const bankChanged = (filled(bankInfoDto?.accountNo) && String(bankInfoDto.accountNo).trim() !== String(oldBank.accountNo ?? '').trim())
        || (filled(bankInfoDto?.ifsc) && String(bankInfoDto.ifsc).trim() !== String(oldBank.ifsc ?? '').trim());
      const upiChanged = filled(upiInfo?.upiNumber) && String(upiInfo.upiNumber).trim() !== String(oldUpi.upiNumber ?? '').trim();
      const customerSet: any = {};
      if (bankChanged && customerData?.benifresiry?.bankAccountBeneficiaryId) {
        await this.deleteBenifresiry(customerData.benifresiry.bankAccountBeneficiaryId);
        customerSet["benifresiry.bankAccountBeneficiaryId"] = "";
      }
      if (upiChanged && customerData?.benifresiry?.upiBeneficiaryId) {
        await this.deleteBenifresiry(customerData.benifresiry.upiBeneficiaryId);
        customerSet["benifresiry.upiBeneficiaryId"] = "";
      }
      if (upiInfo?.image) customerSet["kycInfo.upiImage"] = upiInfo.image;
      if (Object.keys(customerSet).length) {
        await this.customerModel.findOneAndUpdate({ _id: ObjectId(customerid) }, { $set: customerSet }, { new: true, useFindAndModify: false })
      }

      if (!Object.keys(settingSet).length) return settingData;
      return await this.settingCustomerModel.findOneAndUpdate({ customerid: ObjectId(customerid) }, { $set: settingSet }, { new: true, upsert: true, setDefaultsOnInsert: false })
        .lean();
    } catch (err) {
      throw new BadRequestException("Invalid email or password.");
    }
  };

  async addRemark(addRemarkDTO: AddRemarkDTO): Promise<any> {
    try {
      const findCustomer = await this.customerModel.find(
        { _id: addRemarkDTO.customerid });
      if (findCustomer.length != 0) {
        return await this.customerModel.findOneAndUpdate({ _id: ObjectId(addRemarkDTO.customerid) }, { remarkid: addRemarkDTO.remarkid }, { new: true, useFindAndModify: false })
      } else {
        throw new BadRequestException("Customer not found");
      }
    } catch (e) {
      throw new InternalServerErrorException(e);
    }
  };

}
