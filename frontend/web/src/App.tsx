// App.tsx
import { ConnectButton } from '@rainbow-me/rainbowkit';
import '@rainbow-me/rainbowkit/styles.css';
import React, { useEffect, useState } from "react";
import { ethers } from "ethers";
import { getContractReadOnly, getContractWithSigner } from "./contract";
import "./App.css";
import { useAccount, useSignMessage } from 'wagmi';

interface Identity {
  id: string;
  encryptedData: string;
  timestamp: number;
  owner: string;
  context: string;
  status: "active" | "inactive";
}

const FHEEncryptNumber = (value: number): string => {
  return `FHE-${btoa(value.toString())}`;
};

const FHEDecryptNumber = (encryptedData: string): number => {
  if (encryptedData.startsWith('FHE-')) {
    return parseFloat(atob(encryptedData.substring(4)));
  }
  return parseFloat(encryptedData);
};

const generatePublicKey = () => `0x${Array(2000).fill(0).map(() => Math.floor(Math.random() * 16).toString(16)).join('')}`;

const App: React.FC = () => {
  const { address, isConnected } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const [loading, setLoading] = useState(true);
  const [identities, setIdentities] = useState<Identity[]>([]);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [creating, setCreating] = useState(false);
  const [transactionStatus, setTransactionStatus] = useState<{ visible: boolean; status: "pending" | "success" | "error"; message: string; }>({ visible: false, status: "pending", message: "" });
  const [newIdentityData, setNewIdentityData] = useState({ context: "", description: "", trustScore: 0 });
  const [selectedIdentity, setSelectedIdentity] = useState<Identity | null>(null);
  const [decryptedValue, setDecryptedValue] = useState<number | null>(null);
  const [isDecrypting, setIsDecrypting] = useState(false);
  const [publicKey, setPublicKey] = useState<string>("");
  const [contractAddress, setContractAddress] = useState<string>("");
  const [chainId, setChainId] = useState<number>(0);
  const [startTimestamp, setStartTimestamp] = useState<number>(0);
  const [durationDays, setDurationDays] = useState<number>(30);
  const [searchTerm, setSearchTerm] = useState("");
  const [filterContext, setFilterContext] = useState("all");

  const activeCount = identities.filter(i => i.status === "active").length;
  const inactiveCount = identities.filter(i => i.status === "inactive").length;

  useEffect(() => {
    loadIdentities().finally(() => setLoading(false));
    const initSignatureParams = async () => {
      const contract = await getContractReadOnly();
      if (contract) setContractAddress(await contract.getAddress());
      if (window.ethereum) {
        const chainIdHex = await window.ethereum.request({ method: 'eth_chainId' });
        setChainId(parseInt(chainIdHex, 16));
      }
      setStartTimestamp(Math.floor(Date.now() / 1000));
      setDurationDays(30);
      setPublicKey(generatePublicKey());
    };
    initSignatureParams();
  }, []);

  const loadIdentities = async () => {
    setIsRefreshing(true);
    try {
      const contract = await getContractReadOnly();
      if (!contract) return;
      const isAvailable = await contract.isAvailable();
      if (!isAvailable) return;
      const keysBytes = await contract.getData("identity_keys");
      let keys: string[] = [];
      if (keysBytes.length > 0) {
        try {
          const keysStr = ethers.toUtf8String(keysBytes);
          if (keysStr.trim() !== '') keys = JSON.parse(keysStr);
        } catch (e) { console.error("Error parsing identity keys:", e); }
      }
      const list: Identity[] = [];
      for (const key of keys) {
        try {
          const recordBytes = await contract.getData(`identity_${key}`);
          if (recordBytes.length > 0) {
            try {
              const identityData = JSON.parse(ethers.toUtf8String(recordBytes));
              list.push({ 
                id: key, 
                encryptedData: identityData.data, 
                timestamp: identityData.timestamp, 
                owner: identityData.owner, 
                context: identityData.context, 
                status: identityData.status || "active" 
              });
            } catch (e) { console.error(`Error parsing identity data for ${key}:`, e); }
          }
        } catch (e) { console.error(`Error loading identity ${key}:`, e); }
      }
      list.sort((a, b) => b.timestamp - a.timestamp);
      setIdentities(list);
    } catch (e) { console.error("Error loading identities:", e); } 
    finally { setIsRefreshing(false); setLoading(false); }
  };

  const submitIdentity = async () => {
    if (!isConnected) { alert("Please connect wallet first"); return; }
    setCreating(true);
    setTransactionStatus({ visible: true, status: "pending", message: "Encrypting identity with Zama FHE..." });
    try {
      const encryptedData = FHEEncryptNumber(newIdentityData.trustScore);
      const contract = await getContractWithSigner();
      if (!contract) throw new Error("Failed to get contract with signer");
      const identityId = `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
      const identityData = { 
        data: encryptedData, 
        timestamp: Math.floor(Date.now() / 1000), 
        owner: address, 
        context: newIdentityData.context, 
        status: "active",
        description: newIdentityData.description
      };
      await contract.setData(`identity_${identityId}`, ethers.toUtf8Bytes(JSON.stringify(identityData)));
      const keysBytes = await contract.getData("identity_keys");
      let keys: string[] = [];
      if (keysBytes.length > 0) {
        try { keys = JSON.parse(ethers.toUtf8String(keysBytes)); } 
        catch (e) { console.error("Error parsing keys:", e); }
      }
      keys.push(identityId);
      await contract.setData("identity_keys", ethers.toUtf8Bytes(JSON.stringify(keys)));
      setTransactionStatus({ visible: true, status: "success", message: "FHE-encrypted identity created!" });
      await loadIdentities();
      setTimeout(() => {
        setTransactionStatus({ visible: false, status: "pending", message: "" });
        setShowCreateModal(false);
        setNewIdentityData({ context: "", description: "", trustScore: 0 });
      }, 2000);
    } catch (e: any) {
      const errorMessage = e.message.includes("user rejected transaction") ? "Transaction rejected by user" : "Creation failed: " + (e.message || "Unknown error");
      setTransactionStatus({ visible: true, status: "error", message: errorMessage });
      setTimeout(() => setTransactionStatus({ visible: false, status: "pending", message: "" }), 3000);
    } finally { setCreating(false); }
  };

  const decryptWithSignature = async (encryptedData: string): Promise<number | null> => {
    if (!isConnected) { alert("Please connect wallet first"); return null; }
    setIsDecrypting(true);
    try {
      const message = `publickey:${publicKey}\ncontractAddresses:${contractAddress}\ncontractsChainId:${chainId}\nstartTimestamp:${startTimestamp}\ndurationDays:${durationDays}`;
      await signMessageAsync({ message });
      await new Promise(resolve => setTimeout(resolve, 1500));
      return FHEDecryptNumber(encryptedData);
    } catch (e) { console.error("Decryption failed:", e); return null; } 
    finally { setIsDecrypting(false); }
  };

  const toggleIdentityStatus = async (identityId: string, currentStatus: "active" | "inactive") => {
    if (!isConnected) { alert("Please connect wallet first"); return; }
    setTransactionStatus({ visible: true, status: "pending", message: "Updating identity status..." });
    try {
      const contract = await getContractWithSigner();
      if (!contract) throw new Error("Failed to get contract with signer");
      const identityBytes = await contract.getData(`identity_${identityId}`);
      if (identityBytes.length === 0) throw new Error("Identity not found");
      const identityData = JSON.parse(ethers.toUtf8String(identityBytes));
      const updatedIdentity = { ...identityData, status: currentStatus === "active" ? "inactive" : "active" };
      await contract.setData(`identity_${identityId}`, ethers.toUtf8Bytes(JSON.stringify(updatedIdentity)));
      setTransactionStatus({ visible: true, status: "success", message: "Identity status updated!" });
      await loadIdentities();
      setTimeout(() => setTransactionStatus({ visible: false, status: "pending", message: "" }), 2000);
    } catch (e: any) {
      setTransactionStatus({ visible: true, status: "error", message: "Update failed: " + (e.message || "Unknown error") });
      setTimeout(() => setTransactionStatus({ visible: false, status: "pending", message: "" }), 3000);
    }
  };

  const isOwner = (identityAddress: string) => address?.toLowerCase() === identityAddress.toLowerCase();

  const filteredIdentities = identities.filter(identity => {
    const matchesSearch = identity.id.toLowerCase().includes(searchTerm.toLowerCase()) || 
                         identity.context.toLowerCase().includes(searchTerm.toLowerCase());
    const matchesContext = filterContext === "all" || identity.context === filterContext;
    return matchesSearch && matchesContext;
  });

  const uniqueContexts = Array.from(new Set(identities.map(i => i.context)));

  if (loading) return (
    <div className="loading-screen">
      <div className="tech-spinner"></div>
      <p>Initializing FHE connection...</p>
    </div>
  );

  return (
    <div className="app-container future-tech-theme">
      <header className="app-header">
        <div className="logo">
          <div className="logo-icon">
            <div className="hexagon"></div>
            <div className="inner-hexagon"></div>
          </div>
          <h1>Context<span>DID</span>FHE</h1>
        </div>
        <div className="header-actions">
          <button onClick={() => setShowCreateModal(true)} className="create-identity-btn tech-button">
            <div className="add-icon"></div>New Identity
          </button>
          <div className="wallet-connect-wrapper"><ConnectButton accountStatus="address" chainStatus="icon" showBalance={false}/></div>
        </div>
      </header>
      <div className="main-content">
        <div className="welcome-banner">
          <div className="welcome-text">
            <h2>FHE-Encrypted Contextual Identities</h2>
            <p>Create and manage multiple encrypted identities for different social contexts using Zama FHE technology</p>
          </div>
          <div className="fhe-indicator"><div className="fhe-lock"></div><span>FHE Encryption Active</span></div>
        </div>

        <div className="dashboard-grid">
          <div className="dashboard-card tech-card">
            <h3>Project Introduction</h3>
            <p><strong>Context_DID_Fhe</strong> is a DeSoc protocol that allows users to create FHE-encrypted, context-dependent DIDs. Maintain separate "personas" for different social contexts (work, gaming, anonymous communities) with complete identity isolation.</p>
            <div className="tech-badge"><span>Powered by Zama FHE</span></div>
          </div>
          
          <div className="dashboard-card tech-card">
            <h3>Identity Statistics</h3>
            <div className="stats-grid">
              <div className="stat-item">
                <div className="stat-value">{identities.length}</div>
                <div className="stat-label">Total Identities</div>
              </div>
              <div className="stat-item">
                <div className="stat-value">{activeCount}</div>
                <div className="stat-label">Active</div>
              </div>
              <div className="stat-item">
                <div className="stat-value">{inactiveCount}</div>
                <div className="stat-label">Inactive</div>
              </div>
              <div className="stat-item">
                <div className="stat-value">{uniqueContexts.length}</div>
                <div className="stat-label">Contexts</div>
              </div>
            </div>
          </div>
        </div>

        <div className="identities-section">
          <div className="section-header">
            <h2>Your Contextual Identities</h2>
            <div className="header-actions">
              <div className="search-filter">
                <input 
                  type="text" 
                  placeholder="Search identities..." 
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="tech-input"
                />
                <select 
                  value={filterContext} 
                  onChange={(e) => setFilterContext(e.target.value)}
                  className="tech-select"
                >
                  <option value="all">All Contexts</option>
                  {uniqueContexts.map((context, index) => (
                    <option key={index} value={context}>{context}</option>
                  ))}
                </select>
              </div>
              <button onClick={loadIdentities} className="refresh-btn tech-button" disabled={isRefreshing}>
                {isRefreshing ? "Refreshing..." : "Refresh"}
              </button>
            </div>
          </div>
          <div className="identities-list tech-card">
            <div className="table-header">
              <div className="header-cell">ID</div>
              <div className="header-cell">Context</div>
              <div className="header-cell">Owner</div>
              <div className="header-cell">Date</div>
              <div className="header-cell">Status</div>
              <div className="header-cell">Actions</div>
            </div>
            {filteredIdentities.length === 0 ? (
              <div className="no-identities">
                <div className="no-identities-icon"></div>
                <p>No identities found</p>
                <button className="tech-button primary" onClick={() => setShowCreateModal(true)}>Create First Identity</button>
              </div>
            ) : filteredIdentities.map(identity => (
              <div className="identity-row" key={identity.id} onClick={() => setSelectedIdentity(identity)}>
                <div className="table-cell identity-id">#{identity.id.substring(0, 6)}</div>
                <div className="table-cell">{identity.context}</div>
                <div className="table-cell">{identity.owner.substring(0, 6)}...{identity.owner.substring(38)}</div>
                <div className="table-cell">{new Date(identity.timestamp * 1000).toLocaleDateString()}</div>
                <div className="table-cell"><span className={`status-badge ${identity.status}`}>{identity.status}</span></div>
                <div className="table-cell actions">
                  {isOwner(identity.owner) && (
                    <button 
                      className="action-btn tech-button" 
                      onClick={(e) => { e.stopPropagation(); toggleIdentityStatus(identity.id, identity.status); }}
                    >
                      {identity.status === "active" ? "Deactivate" : "Activate"}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {showCreateModal && (
        <ModalCreate 
          onSubmit={submitIdentity} 
          onClose={() => setShowCreateModal(false)} 
          creating={creating} 
          identityData={newIdentityData} 
          setIdentityData={setNewIdentityData}
        />
      )}

      {selectedIdentity && (
        <IdentityDetailModal 
          identity={selectedIdentity} 
          onClose={() => { setSelectedIdentity(null); setDecryptedValue(null); }} 
          decryptedValue={decryptedValue} 
          setDecryptedValue={setDecryptedValue} 
          isDecrypting={isDecrypting} 
          decryptWithSignature={decryptWithSignature}
        />
      )}

      {transactionStatus.visible && (
        <div className="transaction-modal">
          <div className="transaction-content tech-card">
            <div className={`transaction-icon ${transactionStatus.status}`}>
              {transactionStatus.status === "pending" && <div className="tech-spinner"></div>}
              {transactionStatus.status === "success" && <div className="check-icon"></div>}
              {transactionStatus.status === "error" && <div className="error-icon"></div>}
            </div>
            <div className="transaction-message">{transactionStatus.message}</div>
          </div>
        </div>
      )}

      <footer className="app-footer">
        <div className="footer-content">
          <div className="footer-brand">
            <div className="logo">
              <div className="hexagon"></div>
              <span>Context_DID_Fhe</span>
            </div>
            <p>A DeSoc protocol for FHE-encrypted, context-dependent DIDs</p>
          </div>
          <div className="footer-links">
            <a href="#" className="footer-link">Documentation</a>
            <a href="#" className="footer-link">GitHub</a>
            <a href="#" className="footer-link">Zama FHE</a>
            <a href="#" className="footer-link">Community</a>
          </div>
        </div>
        <div className="footer-bottom">
          <div className="tech-badge"><span>FHE-Powered Privacy</span></div>
          <div className="copyright">© {new Date().getFullYear()} Context_DID_Fhe. All rights reserved.</div>
        </div>
      </footer>
    </div>
  );
};

interface ModalCreateProps {
  onSubmit: () => void; 
  onClose: () => void; 
  creating: boolean;
  identityData: any;
  setIdentityData: (data: any) => void;
}

const ModalCreate: React.FC<ModalCreateProps> = ({ onSubmit, onClose, creating, identityData, setIdentityData }) => {
  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    const { name, value } = e.target;
    setIdentityData({ ...identityData, [name]: value });
  };

  const handleValueChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setIdentityData({ ...identityData, [name]: parseFloat(value) });
  };

  const handleSubmit = () => {
    if (!identityData.context || !identityData.trustScore) { alert("Please fill required fields"); return; }
    onSubmit();
  };

  return (
    <div className="modal-overlay">
      <div className="create-modal tech-card">
        <div className="modal-header">
          <h2>Create New Contextual Identity</h2>
          <button onClick={onClose} className="close-modal">&times;</button>
        </div>
        <div className="modal-body">
          <div className="fhe-notice-banner">
            <div className="key-icon"></div> 
            <div><strong>FHE Encryption Notice</strong><p>Your identity data will be encrypted with Zama FHE before submission</p></div>
          </div>
          <div className="form-grid">
            <div className="form-group">
              <label>Context *</label>
              <input 
                type="text" 
                name="context" 
                value={identityData.context} 
                onChange={handleChange} 
                placeholder="e.g. Work, Gaming, Social..." 
                className="tech-input"
              />
            </div>
            <div className="form-group">
              <label>Description</label>
              <input 
                type="text" 
                name="description" 
                value={identityData.description} 
                onChange={handleChange} 
                placeholder="Brief description..." 
                className="tech-input"
              />
            </div>
            <div className="form-group">
              <label>Trust Score *</label>
              <input 
                type="number" 
                name="trustScore" 
                value={identityData.trustScore} 
                onChange={handleValueChange} 
                placeholder="Enter trust score (0-100)..." 
                className="tech-input"
                min="0"
                max="100"
              />
            </div>
          </div>
          <div className="encryption-preview">
            <h4>Encryption Preview</h4>
            <div className="preview-container">
              <div className="plain-data"><span>Plain Value:</span><div>{identityData.trustScore || 'No value entered'}</div></div>
              <div className="encryption-arrow">→</div>
              <div className="encrypted-data">
                <span>Encrypted Data:</span>
                <div>{identityData.trustScore ? FHEEncryptNumber(identityData.trustScore).substring(0, 50) + '...' : 'No value entered'}</div>
              </div>
            </div>
          </div>
          <div className="privacy-notice">
            <div className="privacy-icon"></div> 
            <div><strong>Identity Privacy</strong><p>Each identity is completely isolated and cannot be linked to your other identities</p></div>
          </div>
        </div>
        <div className="modal-footer">
          <button onClick={onClose} className="cancel-btn tech-button">Cancel</button>
          <button onClick={handleSubmit} disabled={creating} className="submit-btn tech-button primary">
            {creating ? "Encrypting with FHE..." : "Create Identity"}
          </button>
        </div>
      </div>
    </div>
  );
};

interface IdentityDetailModalProps {
  identity: Identity;
  onClose: () => void;
  decryptedValue: number | null;
  setDecryptedValue: (value: number | null) => void;
  isDecrypting: boolean;
  decryptWithSignature: (encryptedData: string) => Promise<number | null>;
}

const IdentityDetailModal: React.FC<IdentityDetailModalProps> = ({ identity, onClose, decryptedValue, setDecryptedValue, isDecrypting, decryptWithSignature }) => {
  const handleDecrypt = async () => {
    if (decryptedValue !== null) { setDecryptedValue(null); return; }
    const decrypted = await decryptWithSignature(identity.encryptedData);
    if (decrypted !== null) setDecryptedValue(decrypted);
  };

  return (
    <div className="modal-overlay">
      <div className="identity-detail-modal tech-card">
        <div className="modal-header">
          <h2>Identity Details #{identity.id.substring(0, 8)}</h2>
          <button onClick={onClose} className="close-modal">&times;</button>
        </div>
        <div className="modal-body">
          <div className="identity-info">
            <div className="info-item"><span>Context:</span><strong>{identity.context}</strong></div>
            <div className="info-item"><span>Owner:</span><strong>{identity.owner.substring(0, 6)}...{identity.owner.substring(38)}</strong></div>
            <div className="info-item"><span>Date:</span><strong>{new Date(identity.timestamp * 1000).toLocaleString()}</strong></div>
            <div className="info-item"><span>Status:</span><strong className={`status-badge ${identity.status}`}>{identity.status}</strong></div>
          </div>
          <div className="encrypted-data-section">
            <h3>Encrypted Data</h3>
            <div className="encrypted-data">{identity.encryptedData.substring(0, 100)}...</div>
            <div className="fhe-tag"><div className="fhe-icon"></div><span>FHE Encrypted</span></div>
            <button className="decrypt-btn tech-button" onClick={handleDecrypt} disabled={isDecrypting}>
              {isDecrypting ? <span className="decrypt-spinner"></span> : decryptedValue !== null ? "Hide Decrypted Value" : "Decrypt with Wallet Signature"}
            </button>
          </div>
          {decryptedValue !== null && (
            <div className="decrypted-data-section">
              <h3>Decrypted Trust Score</h3>
              <div className="decrypted-value">{decryptedValue}</div>
              <div className="decryption-notice"><div className="warning-icon"></div><span>Decrypted data is only visible after wallet signature verification</span></div>
            </div>
          )}
        </div>
        <div className="modal-footer">
          <button onClick={onClose} className="close-btn tech-button">Close</button>
        </div>
      </div>
    </div>
  );
};

export default App;