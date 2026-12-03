import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { SchemaTypes, Types, Document } from 'mongoose';
import { User } from './users.entity';
import { Surveyquestion } from './surveyquestion.entity';
export type CustomerDocument = Customer & Document;

@Schema({_id: false})
export class UserAssign extends Document {
  @Prop({ type: SchemaTypes.ObjectId, ref: "User" , index: true})
  userid: User |Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: "User" , index: true})
  reporting: User |Types.ObjectId;
}
export const UserAssignSchema = SchemaFactory.createForClass(UserAssign);

@Schema({_id: false})
export class SurveyData extends Document {
  @Prop({ type: SchemaTypes.ObjectId, ref: "Surveyquestion" , index: true})
  questions: Surveyquestion |Types.ObjectId;

  @Prop({ type: String, required: true })
  answers: string
}
export const SurveyDataSchema = SchemaFactory.createForClass(SurveyData);

@Schema()
export class Customer {

  @Prop({ type: Number , index: true, unique: true, sparse: true})
  refno: number;

  // Id of the same customer in Gajra Gears SFA ("GG SFA Customer ID")
  @Prop({ type: Number, index: true, sparse: true })
  sfaCustomerId: number;

  @Prop({ type: String, required: true , index: true})
  firmName: string;

  @Prop({ type: String, default:""})
  deviceToken: string;

  @Prop({ type: String, required: true , index: true})
  contactPerson: string;

  // Person who buys stock for the shop; optional, set from the mobile Profile.
  @Prop({ type: String, default: '' })
  buyerName: string;

  @Prop({ type: String,  default: '+91' })
  phoneCode: string;

  @Prop({ type: String, required: true , trim: true, index: true, unique: true, sparse: true})
  mobile: string;

  @Prop({ type: String , trim: true, index: true, unique: true, sparse: true})
  email: string;

  @Prop({ type: String })
  avatar: string;

  @Prop({ type: String })
  password: string;

  @Prop({ type: Boolean , default: false })
  firstTimeLogin: Boolean;

  @Prop({ type: Object })
  deviceInfo: {
    appVersion: { type: String },
    deviceToken: { type: String },
    deviceType: { type: String },
    deviceName: { type: String },
  };
  
  @Prop({ type: Object })
  notification: {
    email: { type: Boolean , default: false },
    mobile: { type: Boolean , default: false }
  };
  
  @Prop({ type: String , index: true})
  customerType: string;

  @Prop({ type: Object })
  location: {
    type: { type: String, default: 'Point' },
    coordinates: { type: [Number], default: [0, 0] }
  };

  @Prop({ type: Object })
  address: {
    postalCode: { type: String , index: true},
    address: { type: String , index: true},
    city: { type: String , index: true},
    state: { type: String , index: true},
    country: { type: String , index: true},
  };

  @Prop({ type: Object })
  kycInfo: {
    gstinNo: { type: String},
    gstinImage: { type: String},
    panNo: { type: String},
    panImage: { type: String},
    aadharNo: { type: String},
    aadharFrontImage: { type: String},
    aadharBackImage: { type: String},
    otherNo: { type: String},
    otherName: { type: String},
    otherFrontImage: { type: String},
    otherBackImage: { type: String},
    passbookImage: { type: String},
    upiImage : { type: String },
  };

  @Prop({ type: String , index: true})
  phone: string;

  @Prop({ type: String })
  shopimage: string;

  @Prop({ type: String })
  grade: string;

  @Prop({ type: String })
  status: string;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Beat' , index: true})
  beatid: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'remark' , index: true})
  remarkid: Types.ObjectId;


  @Prop({ type: Object })
  userAssign: {
    userid: { type: Types.ObjectId, index: true },
    reporting: { type: Types.ObjectId , index: true},
  };

  // @Prop({ type: [UserAssignSchema], default: [] })
  // userAssign: Array<UserAssign>;

  @Prop([{ type: SchemaTypes.ObjectId, ref: 'Customer' , index: true}])
  parentid: Types.ObjectId;

  // Parent name typed manually when it does not match an existing customer
  @Prop({ type: String, trim: true })
  parentName: string;

  @Prop({ type: [SurveyDataSchema], default: [] })
  surveyData: Array<SurveyData>;

  @Prop({ type: String })
  otp: string;

  @Prop({ type: Date,default: new Date() })
  createdAt: Date;

  @Prop({ type: SchemaTypes.ObjectId, ref: "User" , index: true})
  createdBy: User |Types.ObjectId;

  @Prop({ type: Boolean , default: true })
  active: Boolean;

  // History of CRM active/inactive changes; each entry carries a mandatory remark.
  @Prop({ type: [Object], default: [] })
  statusRemarks: Array<{
    active: boolean;
    remark: string;
    by?: Types.ObjectId;
    byName?: string;
    createdAt: Date;
  }>;

  @Prop({ type: Object })
  verified: {
    emailVerified: { type: Boolean, default: false },
    mobileVerified: { type: Boolean, default: false },
    gstinVerified: { type: Boolean, default: false },
    panVerified: { type: Boolean, default: false },
    aadharVerified: { type: Boolean, default: false },
    otherVerified: { type: Boolean, default: false },
    bankVerified: { type: Boolean, default: false },
    addressVerified: { type: Boolean, default: false },
    userVerified: { type: Boolean, default: false },
    setPassword: { type: Boolean, default: false },
    upiVerified : { type: Boolean, default: false }
  };

  // KYC review per document (gstin / pan / aadhar / other / bank / upi): Checked by the sales team in the CRM ->
  // Approved by the assigned sales person in the SFA app -> Verified by the sales team in the CRM (verified.*).
  // Cleared when that document is rejected or a new image is uploaded.
  @Prop({ type: Object, default: {} })
  kycChecked: Record<string, {
    checked: boolean; by?: Types.ObjectId; byName?: string; at?: Date;
    approved?: boolean; approvedBy?: Types.ObjectId; approvedByName?: string; approvedAt?: Date;
  } | null>;

  // KYC documents rejected (CRM or SFA app) and not uploaded again / verified since: { [doc]: { at } }.
  // Drives the "Rejected" KYC status filter. Cleared when a new image is uploaded or the document is verified.
  @Prop({ type: Object, default: {} })
  kycRejected: Record<string, { at: Date } | null>;

  @Prop({ type: Object })
  benifresiry : {
    bankAccountBeneficiaryId : { type: String },
    upiBeneficiaryId : { type: String },
  }

  // Set while a redemption is being created, so two parallel requests cannot both spend the same balance
  @Prop({ type: Date })
  redemptionLockUntil: Date;

  @Prop({ type: Date })
  loginAt: Date;

  // Mechanics: loyalty category of the 12 months ending last month (common/utils/mechanic-category.ts, daily cron);
  // category null = no coupon scan in the period
  @Prop({ type: Object })
  loyaltyCategory: {
    category: string;
    levelCode?: string;
    points?: number;
    scans?: number;
    activeMonths?: number;
    activeQuarters?: number;
    period: string;
    endMonth: string;
    updatedAt: Date;
  };

  // Every change of loyaltyCategory.category (e.g. Gold -> Platinum), latest last
  @Prop({ type: [Object], default: undefined })
  loyaltyCategoryHistory: Array<{
    from: string;
    to: string;
    levelCode: string;
    period: string;
    endMonth: string;
    changedAt: Date;
  }>;
}

export const CustomerSchema = SchemaFactory.createForClass(Customer);

// CRM customer list filter by mechanic category
CustomerSchema.index({ 'loyaltyCategory.category': 1 }, { background: true, sparse: true });
